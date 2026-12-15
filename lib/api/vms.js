'use strict'

const crypto = require('crypto')
const { createCollection } = require('../platform/collection')
const { isDegraded } = require('../json-store')
const { settings, saveSettings } = require('../../settings')
const plans = require('../platform/plans')
const sshKeys = require('../platform/ssh-keys')
const audit = require('../platform/audit')
const clients = require('./clients')
const policyMod = require('./policy')
const usage = require('./usage')

// VMs made through the API, and the per-second meter that charges for them.
//
// Each VM is an ordinary saved server (lib/persisted-lab-lifecycle.js) owned
// by its own internal device id `api-<vmId>`, so creating, stopping, backing
// up and reclaiming it all use the existing, tested paths. This module adds:
//   * the client's record of the VM (name, size, keys, pricing snapshot);
//   * the meter: whole seconds a VM runs are charged in credits;
//   * the credit rule: no credits = running VMs are stopped (data kept for
//     settings.reclaimGraceDays, exactly like a lapsed subscription), and
//     nothing new can be created or started.

let vms = createCollection('api-vms.json')
function _reset () { vms = createCollection('api-vms.json'); pendingTasks.clear() }

// Test seam: fakes for the container side and the clock.
const deps = { lifecycle: null, store: null, hostFor: null, probe: null, now: () => Date.now() }
const lifecycle = () => deps.lifecycle || require('../persisted-lab-lifecycle')
const store = () => deps.store || require('../persisted-lab-store')
const hostFor = (uuid) => (deps.hostFor ? deps.hostFor(uuid) : require('../hosts/placement').publicIpForUuid(uuid))

class ApiError extends Error {
  constructor (status, code, message) { super(message); this.status = status; this.code = code }
}

const DAY = 86_400_000
const deviceIdOf = (vmId) => `api-${vmId}`
const get = (vmId) => vms.get(vmId)
const owned = (clientId, vmId) => { const v = vms.get(vmId); return v && v.clientId === clientId ? v : null }
const allOf = (clientId) => vms.filter(v => v.clientId === clientId)
const live = (clientId) => allOf(clientId).filter(v => !['deleted', 'error'].includes(v.status))

// Background work; tests wait on it with idle().
const pendingTasks = new Set()
function track (promise) {
  pendingTasks.add(promise)
  const done = () => pendingTasks.delete(promise)
  promise.then(done, done) // also marks a rejection as handled for this branch; callers still see it
  return promise
}
const idle = async () => { while (pendingTasks.size) await Promise.allSettled([...pendingTasks]) }

const save = (vm) => vms.set(vm.vmId, vm)

// ── what the container side says ───────────────────────────────────────

function recordOf (vm) { return store().get(vm.deviceId) }

// Whether the container is really up: 'running', 'stopped' or 'missing'.
// Throws when the machine cannot be asked (then nothing is concluded).
async function probe (vm) {
  if (deps.probe) return deps.probe(vm)
  const placement = require('../hosts/placement')
  const hostExec = require('../hosts/exec')
  const { containerState } = require('../podman-client')
  return hostExec.runOn(placement.hostForRecord(recordOf(vm)), () => containerState(`lab-${vm.uuid}`))
}

// The status a client sees. A running operation wins; otherwise the saved
// server's own state is the truth.
function statusOf (vm) {
  if (vm.pending) return vm.pending
  if (vm.status === 'deleted' || vm.status === 'error') return vm.status
  const rec = recordOf(vm)
  if (!rec) return vm.status
  if (rec.state === 'suspended') return 'suspended'
  if (rec.state === 'running') return vm.unhealthySince ? 'unavailable' : 'running'
  return 'stopped'
}

// ── the meter ──────────────────────────────────────────────────────────

const isMetered = (vm) => vm.billedUntil != null

// Opens a billing run. The price is snapshotted here: it is whatever the
// pricing says right now, and stays fixed until the VM stops.
function beginRun (vm, now, { keepPricing = false } = {}) {
  if (!(keepPricing && vm.pricing)) {
    const client = clients.get(vm.clientId)
    const policy = policyMod.effective(client)
    const q = policyMod.quote(policy, { memoryMb: vm.memoryMb, cpuCores: vm.cpuCores, diskGb: vm.diskGb })
    vm.pricing = { at: now, version: policy.version, rateMicroPerHour: q.rateMicroPerHour, quote: q, params: policy }
  }
  const { version: pv, rateMicroPerHour: rate } = vm.pricing
  vm.billedUntil = now
  vm.meterEnd = null
  vm.runCharged = 0
  vm.runs = [...(vm.runs || []), { from: now, to: null, rateMicroPerHour: rate, pricingVersion: pv }].slice(-50)
  return vm
}

// Charges whole seconds from billedUntil up to min(now, meterEnd), split at
// UTC midnight so each day's usage is right. Returns micro-credits charged.
function settle (vm, now) {
  if (!isMetered(vm)) return 0
  const end = Math.min(now, vm.meterEnd == null ? now : vm.meterEnd)
  let secs = Math.floor((end - vm.billedUntil) / 1000)
  if (secs <= 0) return 0
  let cursor = vm.billedUntil
  let charged = 0
  let total = 0
  while (secs > 0) {
    const toMidnight = Math.floor((usage.nextMidnight(cursor) - cursor) / 1000)
    const seg = Math.max(1, Math.min(secs, toMidnight))
    // carry keeps the fractions: over a month nothing is lost or invented
    const exact = (vm.pricing.rateMicroPerHour * seg) / 3600 + (vm.carry || 0)
    const cost = Math.floor(exact)
    vm.carry = exact - cost
    if (cost || seg) usage.add(vm.clientId, usage.dayOf(cursor), vm.vmId, cost, seg)
    charged += cost; total += seg
    cursor += seg * 1000; secs -= seg
  }
  vm.billedUntil = cursor
  vm.runCharged = (vm.runCharged || 0) + charged
  vm.chargedMicro = (vm.chargedMicro || 0) + charged
  vm.runSeconds = (vm.runSeconds || 0) + total
  save(vm)
  clients.debit(vm.clientId, charged)
  return charged
}

// Closes the run at endMs (what was used up to then is charged first).
function endRun (vm, endMs) {
  if (!isMetered(vm)) return
  vm.meterEnd = endMs
  settle(vm, endMs)
  const last = (vm.runs || [])[(vm.runs || []).length - 1]
  if (last && last.to == null) last.to = endMs
  vm.billedUntil = null
  vm.meterEnd = null
  save(vm)
}

// A run that never really happened (failed to start): give back what it cost.
function voidRun (vm, reason) {
  const refundMicro = vm.runCharged || 0
  const last = (vm.runs || [])[(vm.runs || []).length - 1]
  const bookedOn = usage.dayOf(last ? last.from : deps.now())
  if (last && last.to == null) { last.to = last.from; last.voided = true }
  vm.billedUntil = null; vm.meterEnd = null; vm.runCharged = 0
  vm.chargedMicro = Math.max(0, (vm.chargedMicro || 0) - refundMicro)
  save(vm)
  if (refundMicro > 0) {
    usage.subtract(vm.clientId, bookedOn, vm.vmId, refundMicro)
    clients.refund(vm.clientId, refundMicro, reason)
  }
}

// ── credit rule ────────────────────────────────────────────────────────

// Devices of VMs whose client still has credits are entitled to a saved
// server; the others are not, and the existing reclaim sweep then does for
// them exactly what it does for a lapsed subscription. Only `api-` ids are touched.
function syncEntitlements () {
  const want = new Set()
  for (const vm of vms.all()) {
    if (vm.status === 'deleted' || vm.status === 'error') continue // no server: it must not hold a slot
    const c = clients.get(vm.clientId)
    if (c && c.balanceMicro > 0) want.add(vm.deviceId)
  }
  const have = new Set(settings.subscriberDeviceIds)
  let changed = false
  for (const id of want) if (!have.has(id)) { settings.subscriberDeviceIds.push(id); changed = true }
  const keep = settings.subscriberDeviceIds.filter(id => !String(id).startsWith('api-') || want.has(id))
  if (keep.length !== settings.subscriberDeviceIds.length) { settings.subscriberDeviceIds = keep; changed = true }
  if (changed) saveSettings()
  return changed
}

const RETRY_MS = 5 * 60 * 1000

// Called by the meter when a client has no credits left: stop what runs.
function enforceCredit (client, now) {
  if (client.balanceMicro > 0) return
  if (clients.markLapsed(client.clientId, now)) {
    require('../platform/outbound').alert({ title: 'ServerKit Labs: API client out of credits', message: `${client.name} has no credits left. Its running VMs are being stopped and are kept for ${settings.reclaimGraceDays} days.`, level: 'info' }).catch(() => {})
    audit.record({ actor: { type: 'system', id: 'api-meter' }, action: 'api.credits_exhausted', target: client.clientId })
  }
  for (const vm of live(client.clientId)) {
    if (vm.pending || statusOf(vm) !== 'running') continue
    if (vm.nextEnforceAt && vm.nextEnforceAt > now) continue
    runStop(vm, 'out_of_credits', now).catch(() => {
      vm.nextEnforceAt = now + RETRY_MS; save(vm)
      alertAdmin('ServerKit Labs: could not stop an API VM without credits', `${client.name}: ${vm.name} (${vm.vmId.slice(0, 8)}) has no credits but could not be stopped (backup failing?). It keeps running unbilled; retrying every 5 minutes.`)
    })
  }
}

// One pass of the meter. Safe to run often.
// A data file that failed to load cleanly means "no record" could be a lie:
// charging, stopping or marking VMs deleted on that basis would do damage.
function dataTrusted () {
  if (isDegraded(vms.file)) return false
  return deps.store ? true : !isDegraded(require('../persisted-lab-store').STORE_FILE)
}

function tick (now = deps.now()) {
  if (!dataTrusted()) { console.error('API meter skipped: a data file failed to load cleanly'); return }
  for (const vm of vms.all()) {
    if (vm.status === 'deleted' || vm.pending) continue
    reconcileOne(vm, now)
    if (isMetered(vm)) settle(vm, now)
  }
  for (const client of clients.all()) enforceCredit(client, now)
  syncEntitlements()
}

// The saved server's own state decides whether the meter runs, so a stop done
// by an admin, the reclaim sweep or a crash is never billed past its end, and
// a server an admin started is billed.
function reconcileOne (vm, now) {
  if (vm.status === 'error') return
  const rec = recordOf(vm)
  if (!rec) {
    if (vm.status !== 'error') { endRun(vm, now); vm.status = 'deleted'; vm.deletedAt = now; vm.deleteReason = vm.deleteReason || 'expired'; save(vm) }
    return
  }
  if (rec.state === 'running') {
    if (vm.status !== 'running') { vm.status = 'running'; save(vm) }
    if (!isMetered(vm) && !vm.unhealthySince) { beginRun(vm, now); save(vm) } // while it is down the health check, not this, decides
  } else {
    if (vm.unhealthySince) { vm.unhealthySince = null; save(vm) }
    if (vm.status === 'running') { vm.status = 'stopped'; vm.stoppedAt = vm.stoppedAt || now; save(vm) }
    endRun(vm, now)
  }
}

// ── health: never bill a VM that is not actually up ────────────────────

const HEAL_EVERY_MS = 5 * 60 * 1000
const MAX_HEAL_TRIES = 3
const alertAdmin = (title, message) => require('../platform/outbound').alert({ title, message, level: 'warning' }).catch(() => {})

// The saved record can say "running" while the container died. Ask the host:
// a VM that is down is not billed from the moment we notice (at most one
// check interval is billed), we try to bring it back, and billing resumes at
// the same price when it answers again. Downtime is never charged after that.
async function healthPass (now = deps.now()) {
  if (!dataTrusted()) return
  for (const vm of vms.all()) {
    if (vm.status === 'deleted' || vm.status === 'error' || vm.pending) continue
    const rec = recordOf(vm)
    if (!rec || rec.state !== 'running') continue
    let state
    try { state = await probe(vm) } catch { continue } // cannot ask the machine: conclude nothing
    if (vm.pending || vm.status === 'deleted') continue // something else took over while we asked
    if (state === 'running') {
      if (vm.unhealthySince) {
        vm.downSeconds = (vm.downSeconds || 0) + Math.floor((now - vm.unhealthySince) / 1000)
        vm.unhealthySince = null; vm.healTries = 0
        beginRun(vm, now, { keepPricing: true })
        save(vm)
      }
      continue
    }
    if (!vm.unhealthySince) {
      settle(vm, now); endRun(vm, now)
      vm.unhealthySince = now; vm.healTries = 0; vm.nextHealAt = now
      save(vm)
      audit.record({ actor: { type: 'system', id: 'api-meter' }, action: 'api.vm.unavailable', target: vm.vmId, meta: { containerState: state } })
      alertAdmin('ServerKit Labs: an API VM is down', `${(clients.get(vm.clientId) || {}).name}: ${vm.name} (${vm.vmId.slice(0, 8)}) is ${state}. Billing is paused; recovery is being tried.`)
    }
    heal(vm, now)
  }
}

// Restart brings back a stopped container, or rebuilds a missing one from its last backup.
function heal (vm, now) {
  if (vm.healTries >= MAX_HEAL_TRIES || now < (vm.nextHealAt || 0)) return
  vm.healTries = (vm.healTries || 0) + 1; vm.nextHealAt = now + HEAL_EVERY_MS
  save(vm)
  track((async () => {
    try { await lifecycle().restartServer(vm.uuid) } catch (err) { console.error(`API VM ${vm.vmId} recovery try ${vm.healTries} failed:`, err.message) }
    if (vm.healTries >= MAX_HEAL_TRIES && vm.unhealthySince) alertAdmin('ServerKit Labs: an API VM could not be recovered', `${vm.name} (${vm.vmId.slice(0, 8)}) is still down after ${MAX_HEAL_TRIES} tries. It is not being billed. Look at it by hand.`)
  })())
}

// After a restart of the app: finish or cancel what was in flight.
function recover (now = deps.now()) {
  for (const vm of vms.all()) {
    if (!vm.pending) continue
    const rec = recordOf(vm)
    const running = rec && rec.state === 'running'
    if (vm.pending === 'provisioning' && !running) { voidRun(vm, 'Provisioning was interrupted'); vm.status = 'error'; vm.error = { code: 'interrupted', message: 'Provisioning was interrupted. You were not charged.' } }
    if (vm.pending === 'deleting' && !rec) { endRun(vm, vm.meterEnd || now); vm.status = 'deleted'; vm.deletedAt = now }
    vm.pending = null; vm.meterEnd = null
    save(vm)
  }
  tick(now)
}

// ── views ──────────────────────────────────────────────────────────────

const credits = (micro) => micro / policyMod.MICRO
const iso = (ms) => (ms ? new Date(ms).toISOString() : null)

function view (vm) {
  const status = statusOf(vm)
  const rec = vm.status === 'deleted' ? null : recordOf(vm)
  const rate = vm.pricing ? vm.pricing.rateMicroPerHour : 0
  const graceStart = rec && rec.reclaimGraceStartedAt
  return {
    id: vm.vmId,
    name: vm.name,
    status,
    memory_mb: vm.memoryMb,
    cpu_cores: vm.cpuCores,
    disk_gb: vm.diskGb,
    price_per_hour: credits(rate),
    price_per_second: credits(rate) / 3600,
    credits_used: credits(vm.chargedMicro || 0),
    runtime_seconds: vm.runSeconds || 0,
    created_at: iso(vm.createdAt),
    last_started_at: iso((vm.runs || []).filter(r => !r.voided).map(r => r.from).pop() || null),
    stopped_at: status === 'stopped' ? iso(vm.stoppedAt) : null,
    stop_reason: status === 'stopped' ? (vm.stopReason || null) : null,
    delete_scheduled_at: graceStart ? iso(graceStart + settings.reclaimGraceDays * DAY) : null,
    ssh: rec ? { host: hostFor(vm.uuid), port: rec.sshPort, user: 'labuser' } : null,
    unavailable_since: status === 'unavailable' ? iso(vm.unhealthySince) : null,
    error: vm.error || null
  }
}

// What an admin sees: the client's view plus the pricing snapshot.
function adminView (vm) {
  return { ...view(vm), clientId: vm.clientId, uuid: vm.uuid, pricing: vm.pricing ? { at: vm.pricing.at, version: vm.pricing.version, rateMicroPerHour: vm.pricing.rateMicroPerHour } : null, runs: (vm.runs || []).slice(-10) }
}

function list (clientId, { page = 1, perPage = 25, q = '', status = '' } = {}) {
  const needle = String(q || '').trim().toLowerCase()
  let rows = allOf(clientId).filter(v => v.status !== 'deleted').sort((a, b) => b.createdAt - a.createdAt).map(view)
  if (needle) rows = rows.filter(v => v.name.toLowerCase().includes(needle) || v.id.toLowerCase().includes(needle))
  if (status) rows = rows.filter(v => v.status === status)
  const total = rows.length
  const start = (page - 1) * perPage
  return { items: rows.slice(start, start + perPage), meta: { page, per_page: perPage, total, total_pages: Math.max(1, Math.ceil(total / perPage)) } }
}

// ── creating ───────────────────────────────────────────────────────────

function cleanKeys (input) {
  const out = []
  for (const line of input || []) {
    try { out.push(sshKeys.parsePublicKey(line).publicKey) } catch (err) { throw new ApiError(422, 'invalid_ssh_key', `ssh_public_keys: ${err.message}`) }
  }
  return [...new Set(out)]
}

function provision (client, input, { ip = null, idempotencyKey = null } = {}) {
  const now = deps.now()
  if (idempotencyKey) {
    const same = allOf(client.clientId).find(v => v.idempotencyKey === idempotencyKey)
    if (same) return { vm: same, replay: true }
  }
  if (!settings.persistedLabsEnabled) throw new ApiError(503, 'service_unavailable', 'Server creation is switched off right now.')
  try { require('../platform/gates').assertAcceptingNew(settings, 'server', store().all().filter(r => r.state !== 'deleted').length) } catch (err) {
    throw new ApiError(503, 'capacity_unavailable', 'No capacity is available right now. Try again later.')
  }

  const policy = policyMod.effective(client)
  const spec = { memoryMb: input.memory_mb, cpuCores: input.cpu_cores, diskGb: input.disk_gb == null ? policy.minDiskGb : input.disk_gb }
  try { policyMod.checkSpec(policy, spec) } catch (err) { throw new ApiError(422, 'invalid_spec', err.message) }
  if (live(client.clientId).length >= policy.maxVmsPerClient) throw new ApiError(409, 'vm_limit_reached', `You can have at most ${policy.maxVmsPerClient} VMs. Delete one first.`)
  const name = String(input.name || `vm-${crypto.randomBytes(3).toString('hex')}`)
  if (live(client.clientId).some(v => v.name.toLowerCase() === name.toLowerCase())) throw new ApiError(409, 'name_taken', 'You already have a VM with that name.')

  const q = policyMod.quote(policy, spec)
  requireCredits(client, q.rateMicroPerHour, policy)
  const sshPublicKeys = cleanKeys(input.ssh_public_keys)

  const vmId = crypto.randomUUID()
  const vm = {
    vmId, uuid: vmId, clientId: client.clientId, deviceId: deviceIdOf(vmId), name, ...spec,
    sshPublicKeys, idempotencyKey, status: 'stopped', pending: 'provisioning', createdAt: now,
    chargedMicro: 0, runSeconds: 0, carry: 0, runs: [], stopReason: null, error: null
  }
  beginRun(vm, now)
  save(vm)
  syncEntitlements() // before the container exists: the reclaim sweep must never see it as unentitled
  audit.record({ actor: { type: 'api', id: client.clientId }, action: 'api.vm.create', target: vmId, meta: { memoryMb: spec.memoryMb, cpuCores: spec.cpuCores, diskGb: spec.diskGb } })

  track((async () => {
    try {
      await lifecycle().provisionPersistedLab(vm.deviceId, vm.uuid, ip)
      vm.status = 'running'
    } catch (err) {
      console.error(`API VM ${vmId} could not be created:`, err.message)
      voidRun(vm, 'Provisioning failed')
      vm.status = 'error'
      const full = /Maximum concurrent|no machine has room/i.test(err.message)
      vm.error = full
        ? { code: 'capacity_unavailable', message: 'No capacity was available. You were not charged.' }
        : { code: 'provision_failed', message: 'The VM could not be created. You were not charged.' }
      require('../platform/outbound').alert({ title: 'ServerKit Labs: an API VM could not be created', message: `${client.name}: ${err.message}` }).catch(() => {})
    }
    vm.pending = null
    save(vm)
    syncEntitlements()
  })())
  return { vm, replay: false }
}

function requireCredits (client, rateMicroPerHour, policy) {
  const needed = Math.max(1, Math.ceil((rateMicroPerHour * policy.minRunwayMinutes) / 60))
  if (client.balanceMicro <= 0 || client.balanceMicro < needed) {
    throw new ApiError(402, 'insufficient_credits', `Not enough credits. You have ${credits(Math.max(0, client.balanceMicro)).toFixed(4)} and need at least ${credits(needed).toFixed(4)} to run this VM. Ask your account manager for more credits.`)
  }
}

// ── start / stop / restart / delete ────────────────────────────────────

function mustBe (vm, ...states) {
  if (vm.pending) throw new ApiError(409, 'operation_in_progress', `This VM is ${vm.pending}. Wait for it to finish.`)
  const s = statusOf(vm)
  if (!states.includes(s)) throw new ApiError(409, 'invalid_state', `This VM is ${s}; it must be ${states.join(' or ')} for this.`)
}

function start (client, vm) {
  mustBe(vm, 'stopped')
  const policy = policyMod.effective(client)
  const q = policyMod.quote(policy, { memoryMb: vm.memoryMb, cpuCores: vm.cpuCores, diskGb: vm.diskGb })
  requireCredits(client, q.rateMicroPerHour, policy)
  const now = deps.now()
  vm.pending = 'starting'; vm.error = null; vm.nextEnforceAt = null
  beginRun(vm, now)
  save(vm)
  syncEntitlements() // a topped-up client's stopped VM is entitled again before it starts
  audit.record({ actor: { type: 'api', id: client.clientId }, action: 'api.vm.start', target: vm.vmId })
  track((async () => {
    try {
      await lifecycle().startServer(vm.uuid)
      vm.status = 'running'; vm.stopReason = null
    } catch (err) {
      console.error(`API VM ${vm.vmId} did not start:`, err.message)
      voidRun(vm, 'Start failed')
      vm.error = { code: 'start_failed', message: 'The VM did not start. You were not charged for the attempt.' }
    }
    vm.pending = null
    save(vm)
  })())
  return vm
}

// Stopping ends the meter at the moment of the request; if the stop fails the
// meter carries on as if nothing happened.
function runStop (vm, reason, now = deps.now()) {
  vm.pending = 'stopping'; vm.meterEnd = now
  save(vm)
  return track((async () => {
    try {
      await lifecycle().withServerLock(vm.uuid, () => lifecycle().stopPersistedLab(vm.uuid))
      vm.status = 'stopped'; vm.stopReason = reason; vm.stoppedAt = now; vm.unhealthySince = null
      endRun(vm, now)
    } catch (err) {
      console.error(`API VM ${vm.vmId} did not stop:`, err.message)
      vm.meterEnd = null
      vm.error = { code: 'stop_failed', message: 'The VM could not be stopped. It is still running; try again.' }
      throw err
    } finally {
      vm.pending = null
      save(vm)
    }
  })())
}

function stop (client, vm) {
  mustBe(vm, 'running', 'unavailable')
  audit.record({ actor: { type: 'api', id: client.clientId }, action: 'api.vm.stop', target: vm.vmId })
  runStop(vm, 'user').catch(() => {})
  return vm
}

function restart (client, vm) {
  mustBe(vm, 'running', 'unavailable')
  vm.pending = 'restarting'; vm.error = null
  save(vm)
  audit.record({ actor: { type: 'api', id: client.clientId }, action: 'api.vm.restart', target: vm.vmId })
  track((async () => {
    try { await lifecycle().restartServer(vm.uuid) } catch (err) {
      console.error(`API VM ${vm.vmId} did not restart:`, err.message)
      vm.error = { code: 'restart_failed', message: 'The VM could not be restarted.' }
    }
    vm.pending = null
    save(vm)
  })())
  return vm
}

function remove (client, vm) {
  if (vm.pending) throw new ApiError(409, 'operation_in_progress', `This VM is ${vm.pending}. Wait for it to finish.`)
  const now = deps.now()
  audit.record({ actor: { type: 'api', id: client.clientId }, action: 'api.vm.delete', target: vm.vmId })
  if (vm.status === 'error' || !recordOf(vm)) { endRun(vm, now); vm.status = 'deleted'; vm.deletedAt = now; vm.deleteReason = 'client'; save(vm); syncEntitlements(); return vm }
  vm.pending = 'deleting'; vm.meterEnd = now
  save(vm)
  track((async () => {
    try {
      await lifecycle().withServerLock(vm.uuid, () => lifecycle().forceDeletePersistedLab(vm.uuid))
      endRun(vm, now)
      vm.status = 'deleted'; vm.deletedAt = now; vm.deleteReason = 'client'
    } catch (err) {
      console.error(`API VM ${vm.vmId} was not deleted:`, err.message)
      vm.meterEnd = null
      vm.error = { code: 'delete_failed', message: 'The VM could not be deleted. Try again.' }
    }
    vm.pending = null
    save(vm)
    syncEntitlements()
  })())
  return vm
}

// ── keys ───────────────────────────────────────────────────────────────

// The platform's own key pair for this VM, so the client can log in without
// uploading anything. Keys the client supplied at creation also work.
function sshAccess (vm) {
  if (vm.status === 'deleted') throw new ApiError(404, 'not_found', 'VM not found.')
  const rec = recordOf(vm)
  if (!rec) throw new ApiError(409, 'invalid_state', 'This VM has no server yet.')
  if (!rec.privateKey || require('../secret-box').isSealed(rec.privateKey)) throw new ApiError(503, 'key_unavailable', 'The access key cannot be read right now. Contact support.')
  return { host: hostFor(vm.uuid), port: rec.sshPort, user: 'labuser', private_key: rec.privateKey, public_key: String(rec.publicKey || '').trim() }
}

const extraKeysFor = (deviceId) => {
  const vm = String(deviceId).startsWith('api-') ? vms.get(String(deviceId).slice(4)) : null
  return vm ? (vm.sshPublicKeys || []).map(publicKey => ({ publicKey })) : []
}

// ── sizing hook ────────────────────────────────────────────────────────

// Tells the lifecycle how big each API VM is. `enforced`: applied even while
// the global "apply plan limits" switch is off.
plans.setDevicePlan((deviceId) => {
  const vm = String(deviceId).startsWith('api-') ? vms.get(String(deviceId).slice(4)) : null
  if (!vm || vm.status === 'deleted') return null
  return {
    planId: 'api-vm', name: 'API VM', kind: 'server', active: true, enforced: true,
    memoryMb: vm.memoryMb, cpuCores: vm.cpuCores, diskGb: vm.diskGb,
    bandwidthGb: null, maxPorts: 0, maxSubdomains: 0, backupRetention: policyMod.current().backupRetention
  }
})

function runwaySeconds (client) {
  const perHour = live(client.clientId).filter(v => isMetered(v)).reduce((s, v) => s + v.pricing.rateMicroPerHour, 0)
  return perHour > 0 && client.balanceMicro > 0 ? Math.floor((client.balanceMicro * 3600) / perHour) : null
}

let timer = null
function startMeter (intervalMs = 15_000) {
  recover()
  let checking = false
  let lastHealth = 0
  timer = setInterval(() => {
    try { tick() } catch (err) { console.error('API meter failed:', err.message) }
    if (!checking && Date.now() - lastHealth >= 30_000) {
      checking = true; lastHealth = Date.now()
      healthPass().catch(err => console.error('API health check failed:', err.message)).finally(() => { checking = false })
    }
  }, intervalMs)
  timer.unref()
}

module.exports = {
  _reset, _put: (vm) => vms.set(vm.vmId, vm), deps, ApiError, get, owned, allOf, live, statusOf, view, adminView, list, provision, start, stop, restart, remove, sshAccess,
  extraKeysFor, tick, healthPass, recover, syncEntitlements, runwaySeconds, startMeter, idle, settle, beginRun, endRun, credits, iso
}
