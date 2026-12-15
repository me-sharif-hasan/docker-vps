'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Fastify = require('fastify')

process.env.JWT_SECRET = 'test-secret'
process.env.ADMIN_KEY = 'test-admin-key'

const { settings } = require('../settings')
const policy = require('../lib/api/policy')
const clients = require('../lib/api/clients')
const usage = require('../lib/api/usage')
const vms = require('../lib/api/vms')
const plans = require('../lib/platform/plans')
const openapi = require('../lib/api/openapi')

settings.persistedLabsEnabled = true

// A stand-in for the container side: records only, no podman.
const records = new Map() // deviceId -> record
const calls = []
let failNextProvision = false
let stopGate = null // when set, a stop waits for it, like a slow backup
const fakeStore = { get: (id) => records.get(id) || null, all: () => [...records.values()] }
const fakeLifecycle = {
  async provisionPersistedLab (deviceId, uuid) {
    calls.push(['provision', deviceId])
    if (failNextProvision) { failNextProvision = false; throw new Error('podman exploded: secret internals') }
    records.set(deviceId, { deviceId, uuid, state: 'running', sshPort: 32111, privateKey: 'PRIVATE-KEY', publicKey: 'ssh-ed25519 AAAA platform' })
  },
  async startServer (uuid) { calls.push(['start', uuid]); byUuid(uuid).state = 'running' },
  async stopPersistedLab (uuid) { calls.push(['stop', uuid]); if (stopGate) await stopGate; byUuid(uuid).state = 'stopped' },
  async restartServer (uuid) { calls.push(['restart', uuid]) },
  async forceDeletePersistedLab (uuid) { calls.push(['delete', uuid]); records.delete(byUuid(uuid).deviceId) },
  withServerLock: (uuid, fn) => fn()
}
const byUuid = (uuid) => [...records.values()].find(r => r.uuid === uuid)

let clock = Date.parse('2026-12-15T10:00:00Z')
vms.deps.lifecycle = fakeLifecycle
vms.deps.store = fakeStore
vms.deps.hostFor = () => '203.0.113.9'
vms.deps.now = () => clock
const advance = (seconds) => { clock += seconds * 1000 }

const apiRoutes = require('../routes/api-v1-routes')
const adminApiRoutes = require('../routes/admin-api-routes')

const routeTable = []
async function build () {
  const app = Fastify()
  app.addHook('onRoute', (r) => routeTable.push(r))
  await app.register(apiRoutes)
  await app.register(adminApiRoutes)
  return app
}

// 5 per month for 2 vCPU / 4 GB / 70 GB, 40/40/20 split, 720 h month, no margin,
// one credit = 0.01 money: easy to check by hand.
function setPricing (extra = {}) {
  return policy.save({ referencePrice: 5, referenceVcpu: 2, referenceRamGb: 4, referenceDiskGb: 70, cpuSharePct: 40, ramSharePct: 40, diskSharePct: 20, hoursPerMonth: 720, marginPct: 0, moneyPerCredit: 0.01, minMemoryMb: 512, maxMemoryMb: 8192, minCpuCores: 0.5, maxCpuCores: 4, minDiskGb: 5, maxDiskGb: 100, maxVmsPerClient: 3, minRunwayMinutes: 10, ...extra }, 'test')
}

// ── pricing ────────────────────────────────────────────────────────────

test('the reference VPS costs exactly its monthly price, margin on top', () => {
  const p = setPricing()
  const ref = { memoryMb: 4096, cpuCores: 2, diskGb: 70 }
  const q = policy.quote(p, ref)
  assert.ok(Math.abs(q.moneyPerSecond.total * 720 * 3600 - 5) < 1e-9, 'a month of the reference VPS is 5')
  assert.ok(Math.abs(q.creditsPerHour - (5 / 720) / 0.01) < 1e-9)
  const withMargin = policy.save({ marginPct: 20 }, 'test')
  const q2 = policy.quote(withMargin, ref)
  assert.ok(Math.abs(q2.moneyPerSecond.total * 720 * 3600 - 6) < 1e-9, '20% margin: 6')
  assert.ok(Math.abs(q2.moneyPerSecond.margin / q2.moneyPerSecond.base - 0.2) < 1e-12)
  setPricing()
})

test('price follows each resource by its share of the reference price', () => {
  const p = setPricing()
  const base = policy.quote(p, { memoryMb: 4096, cpuCores: 2, diskGb: 70 }).moneyPerSecond
  const double = policy.quote(p, { memoryMb: 8192, cpuCores: 4, diskGb: 140 }).moneyPerSecond
  assert.ok(Math.abs(double.total - 2 * base.total) < 1e-15)
  const cpuOnly = policy.quote(p, { memoryMb: 4096, cpuCores: 4, diskGb: 70 }).moneyPerSecond
  assert.ok(Math.abs(cpuOnly.total - base.total * 1.4) < 1e-15, 'doubling CPU adds its 40% share')
})

test('bad pricing is refused and every change keeps a version', () => {
  const before = policy.current().version
  assert.throws(() => policy.save({ cpuSharePct: 50 }, 't'), /add up to 100/)
  assert.throws(() => policy.save({ minMemoryMb: 9000, maxMemoryMb: 1000 }, 't'), /minimum memory/)
  assert.throws(() => policy.save({ marginPct: -1 }, 't'), /marginPct/)
  assert.equal(policy.current().version, before)
  const same = policy.save({}, 't')
  assert.equal(same.version, before, 'saving nothing new makes no new version')
  policy.save({ marginPct: 10 }, 't')
  assert.equal(policy.current().version, before + 1)
  assert.equal(policy.history(3)[0].params.marginPct, 10)
  setPricing()
})

// ── the meter ──────────────────────────────────────────────────────────

test('a VM running an hour is charged its hourly rate to the micro-credit, split at midnight', () => {
  setPricing()
  const c = clients.create({ name: 'Meter Co' }, 'test')
  clients.addCredits(c.clientId, 1000, 'opening balance', 'test')
  const vm = { vmId: 'm1', uuid: 'm1', clientId: c.clientId, deviceId: 'api-m1', name: 'm', memoryMb: 1024, cpuCores: 1, diskGb: 10, status: 'running', createdAt: clock, chargedMicro: 0, runSeconds: 0, carry: 0, runs: [] }
  clock = Date.parse('2026-12-15T23:30:00Z')
  vms.beginRun(vm, clock)
  const rate = vm.pricing.rateMicroPerHour
  advance(3600) // crosses midnight
  const charged = vms.settle(vm, clock)
  assert.ok(Math.abs(charged - rate) <= 1, `an hour costs ${rate}, charged ${charged}`)
  const rows = usage.daily(c.clientId, '2026-12-15', '2026-12-16', 'm1')
  assert.equal(rows[0].seconds, 1800); assert.equal(rows[1].seconds, 1800)
  assert.ok(Math.abs(rows[0].micro - rate / 2) <= 1)
  assert.equal(clients.get(c.clientId).balanceMicro, 1000 * 1e6 - charged)
  // one second at a time never drifts from the whole
  const vm2 = { ...vm, vmId: 'm2', billedUntil: null, runs: [], carry: 0, chargedMicro: 0 }
  vms.beginRun(vm2, clock)
  let sum = 0
  for (let i = 0; i < 3600; i++) { advance(1); sum += vms.settle(vm2, clock) }
  assert.ok(Math.abs(sum - rate) <= 1, 'per-second charging adds up to the hourly rate')
})

// ── the API ────────────────────────────────────────────────────────────

test('whole journey: token, create, poll, ssh key, stop, start, usage, delete', async () => {
  setPricing()
  clock = Date.parse('2026-12-15T10:00:00Z')
  const app = await build()
  const admin = { 'x-admin-key': 'test-admin-key' }
  const adminCall = async (method, url, payload) => { const r = await app.inject({ method, url, headers: admin, payload }); return { code: r.statusCode, ...r.json() } }

  // admin: client, key, credits
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/api-clients' })).statusCode, 401)
  const created = await adminCall('POST', '/api/admin/api-clients', { name: 'Acme Robotics', contact: 'ops@acme.test' })
  assert.equal(created.code, 200, created.error)
  const id = created.data.clientId
  assert.equal((await adminCall('POST', `/api/admin/api-clients/${id}/credits`, { credits: 10 })).code, 400, 'a reason is required')
  const topup = await adminCall('POST', `/api/admin/api-clients/${id}/credits`, { credits: 100, reason: 'prepaid invoice 42' })
  assert.equal(topup.data.credits, 100)
  const key = await adminCall('POST', `/api/admin/api-clients/${id}/keys`, { label: 'ci' })
  assert.match(key.data.oauthClientId, /^skc_/); assert.match(key.data.clientSecret, /^sks_/)
  const listed = await adminCall('GET', `/api/admin/api-clients/${id}`)
  assert.ok(!JSON.stringify(listed).includes(key.data.clientSecret), 'the secret is never shown again')

  // OAuth: wrong secret, then form body, JSON body and HTTP Basic
  const tokenReq = (payload, headers = {}, type = 'json') => app.inject({ method: 'POST', url: '/api/v1/oauth/token', headers, ...(type === 'form' ? { payload: new URLSearchParams(payload).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers } } : { payload }) })
  const wrong = await tokenReq({ grant_type: 'client_credentials', client_id: key.data.oauthClientId, client_secret: 'nope' })
  assert.equal(wrong.statusCode, 401); assert.equal(wrong.json().error, 'invalid_client')
  assert.equal((await tokenReq({ grant_type: 'password', client_id: 'a', client_secret: 'b' })).json().error, 'unsupported_grant_type')
  const viaForm = await tokenReq({ grant_type: 'client_credentials', client_id: key.data.oauthClientId, client_secret: key.data.clientSecret }, {}, 'form')
  assert.equal(viaForm.statusCode, 200); assert.equal(viaForm.json().token_type, 'Bearer')
  const basic = Buffer.from(`${key.data.oauthClientId}:${key.data.clientSecret}`).toString('base64')
  const viaBasic = await tokenReq({ grant_type: 'client_credentials' }, { authorization: `Basic ${basic}` })
  assert.equal(viaBasic.statusCode, 200)
  const token = viaBasic.json().access_token
  const H = { authorization: `Bearer ${token}` }
  const call = async (method, url, payload, extra = {}) => { const r = await app.inject({ method, url, headers: { ...H, ...extra }, payload }); return { code: r.statusCode, ...r.json() } }

  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/vms' })).statusCode, 401)
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/vms', headers: { authorization: 'Bearer junk' } })).statusCode, 401)

  // account and quote
  const acct = await call('GET', '/api/v1/account')
  assert.equal(acct.data.credits.balance, 100); assert.equal(acct.data.limits.memory_mb.max, 8192)
  const quote = await call('GET', '/api/v1/pricing/quote?memory_mb=4096&cpu_cores=2&disk_gb=70')
  assert.ok(Math.abs(quote.data.credits_per_hour - (5 / 720) / 0.01) < 1e-9)
  assert.equal((await call('GET', '/api/v1/pricing/quote?memory_mb=999999&cpu_cores=2')).code, 422)

  // limits are enforced with a clear reason
  const tooBig = await call('POST', '/api/v1/vms', { memory_mb: 99999, cpu_cores: 1 })
  assert.equal(tooBig.code, 422); assert.equal(tooBig.error.code, 'invalid_spec'); assert.match(tooBig.error.message, /memory_mb/)
  assert.equal((await call('POST', '/api/v1/vms', { memory_mb: 1024 })).code, 400)
  assert.equal((await call('POST', '/api/v1/vms', { memory_mb: 1024, cpu_cores: 1, ssh_public_keys: ['not a key'] })).error.code, 'invalid_ssh_key')

  // create: accepted at once, running after the background work
  const first = await call('POST', '/api/v1/vms', { name: 'web-1', memory_mb: 2048, cpu_cores: 1, disk_gb: 20 }, { 'idempotency-key': 'abc' })
  assert.equal(first.code, 202); assert.equal(first.data.status, 'provisioning')
  const vmId = first.data.id
  const again = await call('POST', '/api/v1/vms', { name: 'web-1', memory_mb: 2048, cpu_cores: 1, disk_gb: 20 }, { 'idempotency-key': 'abc' })
  assert.equal(again.code, 200); assert.equal(again.data.id, vmId, 'the same idempotency key makes no second VM')
  assert.equal((await call('POST', '/api/v1/vms', { name: 'WEB-1', memory_mb: 1024, cpu_cores: 1 })).error.code, 'name_taken')
  await vms.idle()
  assert.equal((await call('GET', `/api/v1/vms/${vmId}`)).data.status, 'running')
  assert.deepEqual(calls.filter(c => c[0] === 'provision').length, 1)
  assert.ok(settings.subscriberDeviceIds.includes(`api-${vmId}`), 'entitled while the client has credits')
  assert.equal(plans.ownPlanFor(`api-${vmId}`).memoryMb, 2048, 'the lifecycle is told the size')

  // list: pagination and search
  await call('POST', '/api/v1/vms', { name: 'db-1', memory_mb: 1024, cpu_cores: 1 }); await vms.idle()
  await call('POST', '/api/v1/vms', { name: 'db-2', memory_mb: 1024, cpu_cores: 1 }); await vms.idle()
  assert.equal((await call('POST', '/api/v1/vms', { name: 'db-3', memory_mb: 1024, cpu_cores: 1 })).error.code, 'vm_limit_reached')
  const p1 = await call('GET', '/api/v1/vms?per_page=2&page=1')
  assert.equal(p1.data.length, 2); assert.equal(p1.meta.total, 3); assert.equal(p1.meta.total_pages, 2)
  assert.equal((await call('GET', '/api/v1/vms?per_page=2&page=2')).data.length, 1)
  assert.deepEqual((await call('GET', '/api/v1/vms?q=DB-')).data.map(v => v.name).sort(), ['db-1', 'db-2'])
  assert.equal((await call('GET', '/api/v1/vms?per_page=1000')).code, 400)

  // ssh key
  const ssh = await call('GET', `/api/v1/vms/${vmId}/ssh-key`)
  assert.equal(ssh.data.private_key, 'PRIVATE-KEY'); assert.equal(ssh.data.host, '203.0.113.9'); assert.equal(ssh.data.port, 32111); assert.equal(ssh.data.user, 'labuser')

  // an hour of running is charged; stop ends the meter at the request
  advance(3600)
  vms.tick()
  let release; stopGate = new Promise(resolve => { release = resolve })
  const stop = await call('POST', `/api/v1/vms/${vmId}/stop`)
  assert.equal(stop.code, 202); assert.equal(stop.data.status, 'stopping')
  assert.equal((await call('POST', `/api/v1/vms/${vmId}/stop`)).error.code, 'operation_in_progress')
  advance(600) // the stop itself takes time: not charged
  vms.tick() // even if the meter runs meanwhile, it bills only up to the moment of the request
  release(); stopGate = null
  await vms.idle()
  const stopped = (await call('GET', `/api/v1/vms/${vmId}`)).data
  assert.equal(stopped.status, 'stopped'); assert.equal(stopped.stop_reason, 'user')
  assert.equal(stopped.runtime_seconds, 3600, 'billing ended when the stop was asked for')
  const rate = stopped.price_per_hour
  assert.ok(Math.abs(stopped.credits_used - rate) < 1e-5)
  advance(7200); vms.tick()
  assert.equal((await call('GET', `/api/v1/vms/${vmId}`)).data.runtime_seconds, 3600, 'a stopped VM is not charged')
  assert.equal((await call('POST', `/api/v1/vms/${vmId}/restart`)).error.code, 'invalid_state')

  // usage per day
  const u = await call('GET', '/api/v1/usage?from=2026-12-14&to=2026-12-16')
  assert.equal(u.data.days.length, 3); assert.equal(u.data.days[0].credits, 0)
  const today = u.data.days.find(d => d.date === '2026-12-15')
  assert.ok(today.credits > 0 && today.vms.some(v => v.vm_id === vmId && v.name === 'web-1'))
  assert.equal((await call('GET', '/api/v1/usage?vm_id=00000000-0000-0000-0000-000000000000')).code, 404)
  assert.equal((await call('GET', '/api/v1/usage?from=2026-12-16&to=2026-12-01')).code, 400)

  // start again, then restart and delete
  assert.equal((await call('POST', `/api/v1/vms/${vmId}/start`)).data.status, 'starting'); await vms.idle()
  assert.equal((await call('GET', `/api/v1/vms/${vmId}`)).data.status, 'running')
  assert.equal((await call('POST', `/api/v1/vms/${vmId}/restart`)).code, 202); await vms.idle()
  assert.ok(calls.some(c => c[0] === 'restart'))
  assert.equal((await call('DELETE', `/api/v1/vms/${vmId}`)).code, 202); await vms.idle()
  assert.equal((await call('GET', `/api/v1/vms/${vmId}`)).code, 404)
  assert.ok(!settings.subscriberDeviceIds.includes(`api-${vmId}`))

  // another client never sees this one's VMs
  const other = clients.create({ name: 'Other' }, 't'); clients.addCredits(other.clientId, 5, 'test credit', 't')
  const k2 = clients.createKey(other.clientId, 'x', 't')
  const t2 = (await tokenReq({ grant_type: 'client_credentials', client_id: k2.key.keyId, client_secret: k2.secret })).json().access_token
  const foreign = await app.inject({ method: 'GET', url: `/api/v1/vms/${(await call('GET', '/api/v1/vms')).data[0].id}`, headers: { authorization: `Bearer ${t2}` } })
  assert.equal(foreign.statusCode, 404)

  // revoking the key stops the token that is still unexpired, at once
  assert.equal((await call('GET', '/api/v1/account')).code, 200)
  assert.equal((await adminCall('DELETE', `/api/admin/api-clients/${id}/keys/${key.data.oauthClientId}`)).code, 200)
  assert.equal((await call('GET', '/api/v1/account')).code, 401)
  assert.equal((await tokenReq({ grant_type: 'client_credentials', client_id: key.data.oauthClientId, client_secret: key.data.clientSecret })).statusCode, 401)
})

test('a failed creation costs nothing and hides the internals', async () => {
  setPricing()
  const app = await build()
  const c = clients.create({ name: 'Unlucky' }, 't'); clients.addCredits(c.clientId, 50, 'test credit', 't')
  const k = clients.createKey(c.clientId, 'x', 't')
  const tok = (await app.inject({ method: 'POST', url: '/api/v1/oauth/token', payload: { grant_type: 'client_credentials', client_id: k.key.keyId, client_secret: k.secret } })).json().access_token
  const H = { authorization: `Bearer ${tok}` }
  failNextProvision = true
  const r = await app.inject({ method: 'POST', url: '/api/v1/vms', headers: H, payload: { memory_mb: 1024, cpu_cores: 1 } })
  advance(45); vms.tick() // the meter runs while it is being created
  await vms.idle()
  const vm = (await app.inject({ method: 'GET', url: `/api/v1/vms/${r.json().data.id}`, headers: H })).json().data
  assert.equal(vm.status, 'error'); assert.equal(vm.error.code, 'provision_failed')
  assert.ok(!JSON.stringify(vm).includes('podman'), 'internal error text is not shown')
  assert.equal(clients.get(c.clientId).balanceMicro, 50 * 1e6, 'the attempt was refunded in full')
  assert.equal(vm.credits_used, 0)
  assert.ok(!settings.subscriberDeviceIds.includes(`api-${vm.id}`), 'a VM that failed holds no server slot')
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/vms/${vm.id}`, headers: H })).statusCode, 200)
})

test('no credits: new VMs refused, running ones stopped and kept, credits bring them back', async () => {
  setPricing()
  clock = Date.parse('2026-12-16T00:00:00Z')
  const app = await build()
  const c = clients.create({ name: 'Broke Ltd' }, 't')
  const k = clients.createKey(c.clientId, 'x', 't')
  const tok = (await app.inject({ method: 'POST', url: '/api/v1/oauth/token', payload: { grant_type: 'client_credentials', client_id: k.key.keyId, client_secret: k.secret } })).json().access_token
  const H = { authorization: `Bearer ${tok}` }
  const call = async (method, url, payload) => { const r = await app.inject({ method, url, headers: H, payload }); return { code: r.statusCode, ...r.json() } }

  const none = await call('POST', '/api/v1/vms', { memory_mb: 1024, cpu_cores: 1 })
  assert.equal(none.code, 402); assert.equal(none.error.code, 'insufficient_credits')

  // enough for ~1.5 hours of a 1 GB / 1 vCPU / 5 GB VM
  const q = policy.quote(policy.effective(c), { memoryMb: 1024, cpuCores: 1, diskGb: 5 })
  clients.addCredits(c.clientId, Math.round(q.creditsPerHour * 1.5 * 1e6) / 1e6, 'small top up', 't')
  const made = await call('POST', '/api/v1/vms', { name: 'tiny', memory_mb: 1024, cpu_cores: 1 }); await vms.idle()
  const id = made.data.id
  assert.equal((await call('GET', `/api/v1/vms/${id}`)).data.status, 'running')
  assert.ok((await call('GET', '/api/v1/account')).data.credits.runway_seconds > 0)

  const tickFor = async (seconds) => { for (let t = 0; t < seconds; t += 15) { advance(15); vms.tick(); await vms.idle() } } // like the real meter: every 15 s
  await tickFor(3600)
  assert.equal((await call('GET', `/api/v1/vms/${id}`)).data.status, 'running', 'still has credits after an hour')
  await tickFor(2400) // 100 minutes in: the 90 minutes of credit are gone
  const after = (await call('GET', `/api/v1/vms/${id}`)).data
  assert.equal(after.status, 'stopped'); assert.equal(after.stop_reason, 'out_of_credits')
  assert.ok(after.runtime_seconds <= 5400 + 15, 'charged only for what the credits covered, give or take a tick')
  assert.ok(clients.get(c.clientId).lapsedAt)
  assert.ok(!settings.subscriberDeviceIds.includes(`api-${id}`), 'no longer entitled: the reclaim sweep keeps it for the grace period, then deletes it')
  assert.equal(byUuid(id).state, 'stopped', 'data kept, not deleted')
  assert.equal((await call('POST', `/api/v1/vms/${id}/start`)).error.code, 'insufficient_credits')
  assert.equal((await call('POST', '/api/v1/vms', { memory_mb: 1024, cpu_cores: 1 })).error.code, 'insufficient_credits')

  // credits added during the grace period: entitled again, can be started
  const adminTopup = await app.inject({ method: 'POST', url: `/api/admin/api-clients/${c.clientId}/credits`, headers: { 'x-admin-key': 'test-admin-key' }, payload: { credits: 50, reason: 'paid the invoice' } })
  assert.equal(adminTopup.statusCode, 200)
  assert.ok(settings.subscriberDeviceIds.includes(`api-${id}`))
  assert.equal(clients.get(c.clientId).lapsedAt, null)
  assert.equal((await call('POST', `/api/v1/vms/${id}/start`)).code, 202); await vms.idle()
  assert.equal((await call('GET', `/api/v1/vms/${id}`)).data.status, 'running')
})

test('the price a VM was started at is kept; a new start takes the current price', async () => {
  setPricing()
  clock = Date.parse('2026-12-17T00:00:00Z')
  const app = await build()
  const c = clients.create({ name: 'Snapshot Inc' }, 't'); clients.addCredits(c.clientId, 100, 'test credit', 't')
  const k = clients.createKey(c.clientId, 'x', 't')
  const tok = (await app.inject({ method: 'POST', url: '/api/v1/oauth/token', payload: { grant_type: 'client_credentials', client_id: k.key.keyId, client_secret: k.secret } })).json().access_token
  const H = { authorization: `Bearer ${tok}` }
  const call = async (method, url, payload) => { const r = await app.inject({ method, url, headers: H, payload }); return { code: r.statusCode, ...r.json() } }

  const made = await call('POST', '/api/v1/vms', { name: 'snap', memory_mb: 2048, cpu_cores: 1, disk_gb: 20 }); await vms.idle()
  const id = made.data.id
  const oldPrice = (await call('GET', `/api/v1/vms/${id}`)).data.price_per_hour
  const v1 = policy.current().version

  policy.save({ marginPct: 50 }, 'test') // the operator raises the margin while it runs
  advance(3600); vms.tick()
  const running = (await call('GET', `/api/v1/vms/${id}`)).data
  assert.equal(running.price_per_hour, oldPrice, 'a running VM keeps the price it started at')
  assert.ok(Math.abs(running.credits_used - oldPrice) < 1e-5)
  assert.equal(vms.get(id).pricing.version, v1)

  await call('POST', `/api/v1/vms/${id}/stop`); await vms.idle()
  await call('POST', `/api/v1/vms/${id}/start`); await vms.idle()
  const restarted = (await call('GET', `/api/v1/vms/${id}`)).data
  assert.ok(Math.abs(restarted.price_per_hour - oldPrice * 1.5) < 1e-9, 'the next run is priced with the new margin')
  assert.ok(vms.get(id).pricing.version > v1)
  assert.equal(vms.get(id).runs.length, 2, 'both runs and their prices are on record')
  assert.notEqual(vms.get(id).runs[0].rateMicroPerHour, vms.get(id).runs[1].rateMicroPerHour)
  setPricing()
})

test('admin: pricing editor previews and saves, owner role needed to change', async () => {
  const app = await build()
  const admin = { 'x-admin-key': 'test-admin-key' }
  const prev = await app.inject({ method: 'POST', url: '/api/admin/api-policy/preview', headers: admin, payload: { params: { marginPct: 100 }, sizes: [{ memoryMb: 4096, cpuCores: 2, diskGb: 70 }] } })
  assert.equal(prev.statusCode, 200)
  const d = prev.json().data
  assert.ok(Math.abs(d.sizes[0].quote.moneyPerSecond.total * 720 * 3600 - 10) < 1e-9, '100% margin doubles the reference price')
  assert.ok(Math.abs(d.reference.moneyPerSecond.total - d.sizes[0].quote.moneyPerSecond.total) < 1e-15)
  const bad = await app.inject({ method: 'PUT', url: '/api/admin/api-policy', headers: admin, payload: { cpuSharePct: 90 } })
  assert.equal(bad.statusCode, 400)
  const saved = await app.inject({ method: 'PUT', url: '/api/admin/api-policy', headers: admin, payload: { marginPct: 25 } })
  assert.equal(saved.json().data.policy.marginPct, 25)
  assert.equal((await app.inject({ method: 'PUT', url: '/api/admin/api-policy', payload: { marginPct: 1 } })).statusCode, 401)
  setPricing()
})

test('the OpenAPI document describes exactly the routes that exist', async () => {
  await build()
  const toSpec = (u) => u.replace(/:(\w+)/g, '{$1}')
  const real = new Set()
  for (const r of routeTable) {
    if (!r.url.startsWith('/api/v1/') || r.url.startsWith('/api/v1/docs') || r.url === '/api/v1/openapi.json') continue
    for (const m of [].concat(r.method)) if (m !== 'HEAD') real.add(`${m.toLowerCase()} ${toSpec(r.url)}`)
  }
  const documented = new Set()
  for (const [path, ops] of Object.entries(openapi.build().paths)) for (const m of Object.keys(ops)) documented.add(`${m} ${path}`)
  assert.deepEqual([...real].sort(), [...documented].sort())
  const app = await build()
  const spec = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json()
  assert.equal(spec.openapi, '3.0.3')
  const ui = await app.inject({ method: 'GET', url: '/api/v1/docs/' })
  assert.equal(ui.statusCode, 200); assert.match(ui.headers['content-type'], /html/)
})

test('keys the client sends are put on the VM, and an interrupted creation is cleaned up', async () => {
  setPricing()
  const crypto = require('node:crypto')
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
  const raw = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
  const blob = Buffer.concat([u32(11), Buffer.from('ssh-ed25519'), u32(32), raw])
  const line = `ssh-ed25519 ${blob.toString('base64')} me@laptop`

  const app = await build()
  const c = clients.create({ name: 'Keys Ltd' }, 't'); clients.addCredits(c.clientId, 20, 'test credit', 't')
  const k = clients.createKey(c.clientId, 'x', 't')
  const tok = (await app.inject({ method: 'POST', url: '/api/v1/oauth/token', payload: { grant_type: 'client_credentials', client_id: k.key.keyId, client_secret: k.secret } })).json().access_token
  const H = { authorization: `Bearer ${tok}` }
  const made = await app.inject({ method: 'POST', url: '/api/v1/vms', headers: H, payload: { name: 'withkey', memory_mb: 1024, cpu_cores: 1, ssh_public_keys: [line] } })
  assert.equal(made.statusCode, 202); await vms.idle()
  const id = made.json().data.id
  assert.deepEqual(vms.extraKeysFor(`api-${id}`).map(x => x.publicKey), [line.split(' ').slice(0, 2).join(' ')], 'the comment is dropped, the key kept')
  assert.deepEqual(vms.extraKeysFor('api-unknown'), [])

  // the app restarted while a VM was being created: no server exists, nothing is charged
  const c2 = clients.create({ name: 'Interrupted Ltd' }, 't'); clients.addCredits(c2.clientId, 20, 'test credit', 't')
  const ghost = { vmId: 'ghost', uuid: 'ghost', clientId: c2.clientId, deviceId: 'api-ghost', name: 'ghost', memoryMb: 1024, cpuCores: 1, diskGb: 5, status: 'stopped', pending: 'provisioning', createdAt: clock, chargedMicro: 0, runSeconds: 0, carry: 0, runs: [] }
  const before = clients.get(c2.clientId).balanceMicro
  vms.beginRun(ghost, clock)
  vms._put(ghost)
  advance(30)
  vms.settle(ghost, clock)
  assert.ok(clients.get(c2.clientId).balanceMicro < before, 'the meter ran while it was being created')
  vms.recover()
  const after = vms.get('ghost')
  assert.equal(after.status, 'error'); assert.equal(after.pending, null); assert.equal(after.error.code, 'interrupted')
  assert.equal(clients.get(c2.clientId).balanceMicro, before, 'refunded in full')
})

test('a VM whose container died is not billed while it is down, and billing resumes at the same price', async () => {
  setPricing()
  clock = Date.parse('2026-12-18T09:00:00Z')
  const app = await build()
  const c = clients.create({ name: 'Crashy Ltd' }, 't'); clients.addCredits(c.clientId, 100, 'test credit', 't')
  const k = clients.createKey(c.clientId, 'x', 't')
  const tok = (await app.inject({ method: 'POST', url: '/api/v1/oauth/token', payload: { grant_type: 'client_credentials', client_id: k.key.keyId, client_secret: k.secret } })).json().access_token
  const H = { authorization: `Bearer ${tok}` }
  const get = async (id) => (await app.inject({ method: 'GET', url: `/api/v1/vms/${id}`, headers: H })).json().data

  const made = await app.inject({ method: 'POST', url: '/api/v1/vms', headers: H, payload: { name: 'crashy', memory_mb: 1024, cpu_cores: 1 } }); await vms.idle()
  const id = made.json().data.id
  let containerIs = 'running'
  vms.deps.probe = async (v) => (v.vmId === id ? containerIs : 'running') // other tests' VMs stay healthy
  const restartsBefore = calls.filter(x => x[0] === 'restart').length

  advance(60); vms.tick(); await vms.healthPass()
  assert.equal((await get(id)).status, 'running', 'healthy: nothing changes')
  const billedAtCrash = (await get(id)).runtime_seconds
  assert.equal(billedAtCrash, 60)

  containerIs = 'stopped' // the container crashes; the record still says running
  advance(15); vms.tick(); await vms.healthPass(); await vms.idle()
  const down = await get(id)
  assert.equal(down.status, 'unavailable'); assert.ok(down.unavailable_since)
  assert.equal(calls.filter(x => x[0] === 'restart').length, restartsBefore + 1, 'recovery is tried at once')
  const billedWhenNoticed = down.runtime_seconds
  assert.ok(billedWhenNoticed - billedAtCrash <= 15, 'at most one check interval is billed')

  advance(3600); vms.tick(); await vms.healthPass(); await vms.idle()
  assert.equal((await get(id)).runtime_seconds, billedWhenNoticed, 'an hour of downtime costs nothing')
  advance(300); await vms.healthPass(); await vms.idle()
  advance(300); await vms.healthPass(); await vms.idle()
  advance(300); await vms.healthPass(); await vms.idle()
  assert.equal(calls.filter(x => x[0] === 'restart').length, restartsBefore + 3, 'recovery is tried three times, then left to a human')

  const priceBefore = (await get(id)).price_per_hour
  containerIs = 'running'
  await vms.healthPass()
  const back = await get(id)
  assert.equal(back.status, 'running'); assert.equal(back.price_per_hour, priceBefore, 'same price as before the crash')
  assert.ok(vms.get(id).downSeconds >= 3600)
  advance(100); vms.tick()
  assert.equal((await get(id)).runtime_seconds, billedWhenNoticed + 100, 'billing resumed from the recovery')

  // a client can also restart it by hand while it is down
  containerIs = 'missing'; advance(15); await vms.healthPass(); await vms.idle()
  assert.equal((await get(id)).status, 'unavailable')
  const r = await app.inject({ method: 'POST', url: `/api/v1/vms/${id}/restart`, headers: H }); await vms.idle()
  assert.equal(r.statusCode, 202)

  // a machine that cannot be asked changes nothing
  containerIs = 'running'; await vms.healthPass()
  vms.deps.probe = async () => { throw new Error('host unreachable') }
  const s0 = (await get(id)).status
  await vms.healthPass()
  assert.equal((await get(id)).status, s0)
  vms.deps.probe = null
})
