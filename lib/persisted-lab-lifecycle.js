'use strict'

const fs = require('fs')
const { settings } = require('../settings')
const store = require('./persisted-lab-store')
const { isDegraded } = require('./json-store')
const secretBox = require('./secret-box')
const { SETTINGS_FILE } = require('../settings')
const snapshotLog = require('./snapshot-log')
const snapshotStore = require('./snapshot-store')
const { workFile } = require('./work-dir')
const {
  podman, generateSshKeyPair, createContainer, waitForSshReady,
  containerState, removeContainer, importImage, exportContainerStream
} = require('./podman-client')
const { usedPorts, getRandomPort, openFirewallPort, closeFirewallPort } = require('./firewall-ports')
const hostExec = require('./hosts/exec')
const placement = require('./hosts/placement')
const { usedProjectIds, nextProjectId, assignDiskQuota, reserveProjectId } = require('./disk-quota')
const { computeEntitlement } = require('./entitlement')
const verifiedEntitlements = require('./verified-entitlement-store')
const { getNetIoBytes } = require('./container-stats')
const lifetimeBandwidth = require('./lifetime-bandwidth-store')
const plans = require('./platform/plans')
const { assertAcceptingNew } = require('./platform/gates')
const { createCollection } = require('./platform/collection')
const { MB } = require('./constants')
const { spawn } = require('child_process')

// Hooks run after a server is up (fresh, resumed or restored). The user's
// extra SSH keys use this: the container's entrypoint rewrites
// authorized_keys from the platform key on every boot, which would drop them.
const startHooks = []
function onServerStarted (fn) { startHooks.push(fn) }
async function runStartHooks (record) {
  for (const fn of startHooks) {
    try { await fn(record) } catch (err) { console.error(`Start hook failed for ${record.uuid}:`, err.message) }
  }
}

// What a container was actually created with, kept on its record so the
// panel can show real numbers. null = the built-in limits in constants.js.
function limitSummary (limits) {
  if (!limits) return null
  return { memoryMb: Math.round(limits.memoryBytes / MB), cpuCores: limits.cpus, disk: String(limits.diskLimit).replace(/g$/i, ' GB') }
}

// One operation at a time per server (backup / restore / suspend ...).
const busy = new Set()
async function withServerLock (uuid, fn) {
  if (busy.has(uuid)) throw new Error('Another operation is already running on this server. Try again in a minute.')
  busy.add(uuid)
  try { return await fn() } finally { busy.delete(uuid) }
}

// Plan limits are applied to NEW containers only, and only when the admin
// has switched settings.applyPlanLimits on. Containers that already exist
// keep the limits they were created with until they are recreated.
function limitsFor (deviceId) {
  // A server sold by size (API VMs) always gets exactly that size, whatever
  // the switch says and whatever the owner's entitlement is at this moment.
  const own = plans.ownPlanFor(deviceId)
  if (!(own && own.enforced)) {
    if (!settings.applyPlanLimits) return undefined
  }
  const entitlement = computeEntitlement({ deviceId, settings, verifiedEntitlement: verifiedEntitlements.get(deviceId) })
  const plan = own && own.enforced ? own : plans.planFor(entitlement, verifiedEntitlements.get(deviceId), deviceId)
  return {
    memoryBytes: plan.memoryMb * MB,
    // Memory plus swap. A small swap means a runaway job is killed within
    // seconds instead of grinding the whole server to a halt for minutes.
    swapBytes: Math.round(plan.memoryMb * 1.125) * MB,
    cpus: plan.cpuCores,
    diskLimit: `${plan.diskGb}g`
  }
}

// What a new server for this owner will be limited to; null while plan limits
// are off, when every server gets the small built-in size.
function sizeFor (deviceId) {
  const limits = limitsFor(deviceId)
  return limits ? { cpuCores: limits.cpus, memoryMb: Math.round(limits.memoryBytes / MB) } : null
}

// Subscribers who have not created their server yet. Each one still holds a slot.
function waitingForServer () {
  const paid = verifiedEntitlements.all().filter(r => r.kind === 'subscription' && r.active).map(r => r.deviceId)
  return [...new Set([...paid, ...settings.subscriberDeviceIds])].filter(id => {
    const record = store.get(id)
    return !record || record.state === 'deleted'
  })
}

// Whether there is room to sell one more server, after everyone already owed one.
function canSellServer () {
  const waiting = waitingForServer().length
  try {
    assertAcceptingNew(settings, 'server', store.all().filter(r => r.state !== 'deleted').length + waiting)
  } catch {
    return false
  }
  if (!settings.applyPlanLimits) return true
  const plan = plans.list().find(p => p.active && p.kind === 'server')
  return !plan || placement.freeSlots({ cpuCores: plan.cpuCores, memoryMb: plan.memoryMb }) > waiting
}

// Two taps, or a retry while the first try is still running, must not make two containers.
const provisioning = new Map() // deviceId -> promise
function provisionPersistedLab (deviceId, uuid, ip) {
  let running = provisioning.get(deviceId)
  if (!running) {
    running = provisionOnce(deviceId, uuid, ip).finally(() => provisioning.delete(deviceId))
    provisioning.set(deviceId, running)
  }
  return running
}

// The owner's plan says how many backups are kept (it is what the panel
// shows); the global setting covers servers with no paid plan.
function retentionFor (uuid) {
  const record = store.findByUuid(uuid)
  if (!record) return settings.backupRetention
  const verified = verifiedEntitlements.get(record.deviceId)
  const entitlement = computeEntitlement({ deviceId: record.deviceId, settings, verifiedEntitlement: verified })
  const plan = plans.planFor(entitlement, verified, record.deviceId)
  return plan && plan.kind === 'server' && plan.backupRetention > 0 ? plan.backupRetention : settings.backupRetention
}

// Best-effort: folds this container's current cumulative net_io into its
// uuid's lifetime total (see lib/lifetime-bandwidth-store.js for why this
// can't just be "read and store the cumulative number"). Never throws -
// a container that's mid-crash or already half-gone shouldn't block the
// stop/delete it's called from over a stats read.
async function recordBandwidth(uuid, containerId) {
  try {
    const { bytesIn, bytesOut } = await getNetIoBytes(containerId)
    lifetimeBandwidth.record(uuid, containerId, bytesIn, bytesOut)
  } catch { /* container unreachable - this observation point is skipped, not fatal */ }
}

// Policy for the "persisted" branch of the lab state machine - see the
// design doc's state table (NONE -> PROVISIONING -> RUNNING -> IDLE_STOPPING
// -> SNAPSHOT_PENDING -> STOPPED -> (reconnect) RUNNING, or -> RECLAIM_GRACE
// -> DELETED). This module owns that branch; container-manager.js's
// provisionContainer/destroyContainer delegate here when an entitlement
// says `persisted: true`.

function connectionResultFrom(record) {
  if (secretBox.isSealed(record.privateKey)) {
    throw new Error('This server\'s access key cannot be read. Contact support.')
  }
  return {
    uuid: record.uuid,
    sshPort: record.sshPort,
    privateKey: record.privateKey,
    user: 'labuser',
    expiresAt: null, // persisted - no session timer
    timeRemainingSeconds: null
  }
}

async function startFreshPersistedContainer(deviceId, uuid, ip) {
  assertAcceptingNew(settings, 'server', store.all().filter(r => r.state !== 'deleted').length)
  const need = sizeFor(deviceId)
  const host = placement.pickHost(Date.now(), { need })
  const release = placement.reserve(host, need)
  try {
    return await hostExec.runOn(host, () => startFreshOnHost(host, deviceId, uuid, ip))
  } finally { release() }
}

async function startFreshOnHost(host, deviceId, uuid, ip) {
  const limits = limitsFor(deviceId)
  const { privateKey, publicKey } = await generateSshKeyPair()
  const range = placement.portRangeFor(host)
  const sshPort = getRandomPort(range.portStart, range.portEnd)
  usedPorts.add(sshPort)
  const projectId = nextProjectId()

  let containerId
  try {
    containerId = await createContainer(uuid, publicKey, sshPort, undefined, limits)
    await assignDiskQuota(containerId, projectId, limits && limits.diskLimit)
    await openFirewallPort(uuid, sshPort)
    await waitForSshReady(sshPort)
  } catch (err) {
    usedPorts.delete(sshPort)
    usedProjectIds.delete(projectId)
    if (containerId) await podman(['rm', '-f', containerId]).catch(() => {})
    throw err
  }

  const record = {
    deviceId,
    uuid,
    containerId,
    sshPort,
    projectId,
    publicKey,
    privateKey,
    limits: limitSummary(limits),
    hostId: host.hostId,
    state: 'running',
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    reclaimGraceStartedAt: null,
    snapshotKey: null
  }
  store.set(deviceId, record)
  await runStartHooks(record)
  return record
}

async function resumeStoppedContainer(record) {
  const containerName = `lab-${record.uuid}`
  await podman(['start', containerName])
  usedPorts.add(record.sshPort)
  await openFirewallPort(record.uuid, record.sshPort)
  await waitForSshReady(record.sshPort)

  record.state = 'running'
  record.lastSeenAt = Date.now()
  record.reclaimGraceStartedAt = null
  store.set(record.deviceId, record)
  await runStartHooks(record)
  return record
}

// After a disaster restore the disk is still in a file on the operator's
// computer. Until it is uploaded, nothing may stand in for it.
function assertNotAwaitingImport (record) {
  if (record && record.awaitingImport) {
    throw Object.assign(new Error('This server is being restored after a disruption. Please try again later.'), { statusCode: 503 })
  }
}

// Local container/disk is gone (host rebuild, or the reclaim sweep had
// already wiped it locally while the R2 copy was still inside its grace
// window) - rebuild a container from the R2 snapshot. Returns null if
// there's nothing to restore (never snapshotted, or the snapshot itself is
// gone), letting the caller fall back to provisioning fresh.
async function restoreFromSnapshot(record, { onlyBackups = null } = {}) {
  assertNotAwaitingImport(record)
  const tmpTar = workFile(`lab-restore-${record.uuid}.tar`)

  // A storage error here must NOT read as "nothing to restore": the caller
  // would then provision a fresh empty server over the owner's record. So
  // listing errors propagate (the user sees a failure, data stays in the
  // store). Only a clean, successful listing that finds no backups returns
  // null.
  const backups = onlyBackups || await snapshotStore.listBackups(record.uuid)
  if (backups.length === 0) return null

  const imageTag = `serverkit-lab-restore:${record.uuid}`

  // Newest backup first; a backup that downloads short or will not import
  // (corrupt) falls back to the next older one instead of failing outright.
  let lastError
  let imported = false
  for (const backup of backups) {
    try {
      await snapshotStore.downloadBackupToFile(backup.key, tmpTar)
      await importImage(tmpTar, imageTag)
      imported = true
      break
    } catch (err) {
      lastError = err
      snapshotLog.recordAttempt({ uuid: record.uuid, status: 'failure', key: backup.key, error: `restore: ${err.message}` })
    }
  }
  if (!imported) {
    fs.rm(tmpTar, { force: true }, () => {})
    throw new Error(`None of ${backups.length} backup(s) could be restored: ${lastError.message}`)
  }

  try {
    return await buildFromImage(record, imageTag)
  } finally {
    fs.rm(tmpTar, { force: true }, () => {})
  }
}

// A running server for [record] from an imported disk image.
async function buildFromImage (record, imageTag) {
  const projectId = nextProjectId()
  const limits = limitsFor(record.deviceId)
  let containerId
  try {
    containerId = await createContainer(record.uuid, record.publicKey, record.sshPort, imageTag, limits)
    await assignDiskQuota(containerId, projectId, limits && limits.diskLimit)
    usedPorts.add(record.sshPort)
    await openFirewallPort(record.uuid, record.sshPort)
    await waitForSshReady(record.sshPort)
  } catch (err) {
    usedProjectIds.delete(projectId)
    if (containerId) await podman(['rm', '-f', containerId]).catch(() => {})
    throw err
  } finally {
    // No -f here, deliberately. Confirmed live on two separate hosts:
    // `podman rmi -f` doesn't just drop the tag, it cascade-removes any
    // container still using that image - which on the success path is the
    // very container this function just created and is trying to keep
    // alive. The running container dies and vanishes within seconds of
    // every restore. Without -f, rmi is a no-op (caught) while the
    // container is still using the image, and only cleans up the tag once
    // nothing references it any more (e.g. after a later forceDelete).
    await podman(['rmi', imageTag]).catch(() => {})
  }

  // The id the previous incarnation held would otherwise leak for good.
  if (record.projectId && record.projectId !== projectId) usedProjectIds.delete(record.projectId)
  record.containerId = containerId
  record.projectId = projectId
  record.limits = limitSummary(limits)
  record.state = 'running'
  record.lastSeenAt = Date.now()
  record.reclaimGraceStartedAt = null
  store.set(record.deviceId, record)
  await runStartHooks(record)
  return record
}

async function provisionOnce(deviceId, uuid, ip) {
  const existing = store.get(deviceId)
  assertNotAwaitingImport(existing)

  if (existing && existing.state === 'suspended') {
    throw new Error('This server is suspended. Contact support.')
  }

  if (existing) {
    const containerName = `lab-${existing.uuid}`
    const state = await hostExec.runOn(placement.hostForRecord(existing), () => containerState(containerName))

    if (state === 'running') {
      existing.lastSeenAt = Date.now()
      store.set(deviceId, existing)
      return connectionResultFrom(existing)
    }

    if (state === 'stopped') {
      const resumed = await resumeStoppedContainer(existing)
      return connectionResultFrom(resumed)
    }

    // state === 'missing': local container/disk gone. Try R2 before
    // falling through to provisioning fresh under the same device record.
    const restored = await restoreFromSnapshot(existing)
    if (restored) return connectionResultFrom(restored)
  }

  const freshUuid = existing ? existing.uuid : uuid
  const fresh = await startFreshPersistedContainer(deviceId, freshUuid, ip)
  return connectionResultFrom(fresh)
}

// Runs [uuid]'s export+upload and returns the verified result, or throws -
// never trusts `upload.done()` resolving as proof the export actually
// produced data. Confirmed live: a `podman export` that fails fast (closes
// its stdout with nothing written) still lets the S3 Upload "succeed" with
// a 0-byte object, silently overwriting the last good snapshot in R2 with
// garbage. A real lab disk is never 0 bytes, and the export child's own
// exit code is the authoritative signal - both are checked before anything
// downstream is allowed to treat this as a successful snapshot.
async function exportAndVerify(uuid, containerId) {
  const exportProcess = exportContainerStream(containerId)
  let stderr = ''
  exportProcess.stderr.on('data', chunk => { stderr += chunk })
  const exitCode = new Promise(resolve => exportProcess.on('close', resolve))

  // Every backup is a NEW object (see snapshot-store.js). If this one turns
  // out bad it is deleted and the previous backups are untouched - the old
  // behaviour overwrote the only copy before checking.
  const uploadResult = await snapshotStore.uploadSnapshotStream(uuid, exportProcess.stdout)
  const code = await exitCode

  let problem = null
  if (code !== 0) problem = `podman export exited ${code}: ${stderr.trim() || '(no stderr)'}`
  else if (!uploadResult.sizeBytes) problem = 'podman export produced an empty (0 byte) snapshot - refusing to treat as success'
  if (problem) {
    await snapshotStore.deleteObject(uploadResult.key).catch(() => {})
    throw new Error(problem)
  }

  try {
    await snapshotStore.pruneBackups(uuid, retentionFor(uuid))
  } catch (err) {
    // Pruning is housekeeping; a failure here must not fail a good backup.
    console.error(`Backup prune failed for ${uuid}:`, err.message)
  }
  return uploadResult
}

// Snapshot-then-stop, in that order, always. Never the reverse - a failed
// snapshot must never be followed by a stop, or the owner's most recent
// changes are gone with nothing in R2 to show for them.
async function stopPersistedLab(uuid) {
  const record = store.findByUuid(uuid)
  if (!record) throw new Error('Session not found')

  // Local container is already gone (confirmed live: a restored/imported
  // container can vanish out from under a clean `podman stop`, not just
  // exit) - nothing to export. Mark stopped without touching R2, so the
  // last real snapshot there stays the source of truth for the next
  // restore instead of being clobbered by an export of nothing.
  const state = await containerState(`lab-${record.uuid}`)
  if (state === 'missing') {
    usedPorts.delete(record.sshPort)
    await closeFirewallPort(record.sshPort).catch(() => {})
    record.state = 'stopped'
    store.set(record.deviceId, record)
    return { uuid, destroyed: false, stopped: true, snapshotted: false }
  }

  await recordBandwidth(uuid, record.containerId)

  let uploadResult
  try {
    uploadResult = await exportAndVerify(uuid, record.containerId)
    snapshotLog.recordAttempt({ uuid, status: 'success', key: uploadResult.key, sizeBytes: uploadResult.sizeBytes })
  } catch (err) {
    snapshotLog.recordAttempt({ uuid, status: 'failure', error: err.message })
    // Leave the container running - caller (idle sweep or an explicit
    // "end session" request) will see it's still running and can retry
    // later rather than losing data to a stop that never got snapshotted.
    throw new Error(`Snapshot failed, container left running: ${err.message}`)
  }

  await podman(['stop', record.containerId]).catch(() => {})
  usedPorts.delete(record.sshPort)
  await closeFirewallPort(record.sshPort)

  record.state = 'stopped'
  record.snapshotKey = uploadResult.key
  store.set(record.deviceId, record)
  return { uuid, destroyed: false, stopped: true, snapshotted: true }
}

function isPersistedUuid(uuid) {
  return !!store.findByUuid(uuid)
}

// Admin's explicit "force destroy" action from the dashboard - an
// intentional throw-it-away, unlike the automatic idle sweep. Still
// attempts a best-effort snapshot first (no reason to lose data if R2 is
// reachable), but - deliberately unlike stopPersistedLab - proceeds with
// the deletion even if that snapshot fails, since the admin asked for
// deletion specifically, not a stop.
async function forceDeletePersistedLab(uuid) {
  const record = store.findByUuid(uuid)
  if (!record) return null

  const state = await containerState(`lab-${record.uuid}`)
  if (state !== 'missing') {
    await recordBandwidth(uuid, record.containerId)
    try {
      const result = await exportAndVerify(uuid, record.containerId)
      snapshotLog.recordAttempt({ uuid, status: 'success', key: result.key, sizeBytes: result.sizeBytes })
    } catch (err) {
      snapshotLog.recordAttempt({ uuid, status: 'failure', error: `force-delete snapshot: ${err.message}` })
    }
  }

  await removeContainer(record.containerId)
  await snapshotStore.deleteSnapshot(uuid).catch(() => {})
  usedPorts.delete(record.sshPort)
  usedProjectIds.delete(record.projectId)
  await closeFirewallPort(record.sshPort).catch(() => {})
  store.remove(record.deviceId)

  return { destroyed: true, containerId: record.containerId, containerName: `lab-${uuid}` }
}

// Called on every GET /labs/:uuid (connection-details poll) - the only
// client heartbeat this backend has, since SSH traffic itself isn't
// observable here. No idle-stop depends on this any more; it's kept for
// the admin dashboard's "last seen" display.
function touchPersistedLab(uuid) {
  const record = store.findByUuid(uuid)
  if (!record) return null
  record.lastSeenAt = Date.now()
  store.set(record.deviceId, record)
  return record
}

// Persisted labs are meant to run continuously - cron jobs, servers,
// anything a real always-on VPS would run - so there is deliberately no
// idle-stop any more (a prior version stopped a lab after N minutes of no
// API activity, which only ever measured "app not open", not "VM not in
// use", and would silently kill a cron-only lab nobody was ever idle on).
// The only things that stop a running persisted lab now are an explicit
// owner/admin action (forceDeletePersistedLab) or its entitlement lapsing
// (reclaimSweep below).

// Brings one record's container to 'running', whatever state it's actually
// in right now - already up, merely stopped (resume), or gone entirely
// (restore from R2). Shared by the boot-time sweep below and the admin
// dashboard's manual "resume" action. Throws if there's nothing to restore.
async function resumeOne(record) {
  assertNotAwaitingImport(record)
  const state = await containerState(`lab-${record.uuid}`)
  if (state === 'running') return record
  if (state === 'stopped') return resumeStoppedContainer(record)
  const restored = await restoreFromSnapshot(record)
  if (!restored) throw new Error(`No R2 snapshot to restore ${record.uuid} from`)
  return restored
}

// Brings every lab that was running before a restart back up, so a server
// restart or host reboot is never silent downtime for the owner - without
// this, a stopped-but-not-missing lab would just sit there until the owner
// happened to reopen the app and hit /labs/provision. Call once at process
// startup, after the HTTP server is already listening.
async function resumeAllOnBoot() {
  reserveFromStore()
  for (const record of store.all()) {
    if (record.state !== 'running' || record.awaitingImport) continue
    try {
      await resumeOne(record)
    } catch (err) {
      console.error(`Boot-resume failed for ${record.uuid}:`, err.message)
    }
  }
}

// An extra host can reboot while the master keeps running, and nothing there
// restarts containers. This brings its servers back on the next sweep. The
// master's own servers are covered by resumeAllOnBoot.
async function resumeRemoteSweep() {
  for (const record of store.all()) {
    if (record.state !== 'running' || placement.idOf(record) === 'local' || busy.has(record.uuid)) continue
    try {
      await withServerLock(record.uuid, () => resumeOne(record))
    } catch (err) {
      console.error(`Resume on ${record.hostId} failed for ${record.uuid}:`, err.message)
    }
  }
}

// Admin dashboard's manual "resume" action - unlike resumeAllOnBoot, this
// acts regardless of the record's stored state (an admin may want to bring
// a stopped or reclaim_grace lab back without waiting for the owner to
// reconnect), and throws instead of swallowing the error so the API call
// that triggered it gets a real failure back.
async function adminResumeLab(uuid) {
  const record = store.findByUuid(uuid)
  if (!record) throw new Error('No persisted lab for this uuid')
  if (record.state === 'suspended') throw new Error('This server is suspended. Unsuspend it first.')
  return resumeOne(record)
}

// Sanitized snapshot of every persisted lab for the admin dashboard - the
// store itself is the authoritative source (unlike /api/admin/stats, which
// only reflects whatever's currently live in podman, missing anything
// that's reclaim_grace or purely R2-backed with no local container at all).
// Joins in the uuid's lifetime transfer total alongside it.
function listPersistedLabs() {
  return store.all().map(store.sanitize).map(record => {
    const bandwidth = lifetimeBandwidth.get(record.uuid)
    return {
      ...record,
      lifetimeBytesIn: bandwidth?.bytesIn ?? 0,
      lifetimeBytesOut: bandwidth?.bytesOut ?? 0
    }
  })
}

// A lab that never stops (the normal case now - see the always-on comment
// above) would otherwise only ever have its lifetime bandwidth folded in at
// teardown, which for a genuinely always-on subscriber may be months away
// or never. This keeps the running total current without waiting for that.
async function bandwidthSweep() {
  for (const record of store.all()) {
    if (record.state !== 'running') continue
    await recordBandwidth(record.uuid, record.containerId)
      .catch(err => console.error(`Bandwidth check failed for ${record.uuid}:`, err.message))
  }
}

// Reclaims a lab whose owner's entitlement has lapsed: stops a still-running
// one first (snapshotting it, same as any other stop), moves a stopped one
// into reclaim_grace, then hard-deletes (container, disk, R2 snapshot, the
// registry record) once reclaimGraceDays has elapsed in that state. Never
// deletes anything still inside its grace window - re-subscribing during
// that window is what provisionPersistedLab's restore path is for.
async function reclaimSweep() {
  // With the feature switch off, computeEntitlement reports NOBODY as
  // persisted, so this sweep would read every saved server as lapsed, stop
  // it, and delete it (and its backups) after the grace period. Flipping a
  // switch must never delete customer data. The same applies when a store
  // that feeds the entitlement decision failed to load cleanly.
  if (!settings.persistedLabsEnabled) return { skipped: 'persisted labs are switched off' }
  if (isDegraded(SETTINGS_FILE) || isDegraded(verifiedEntitlements.STORE_FILE) || isDegraded(store.STORE_FILE)) {
    console.error('Reclaim sweep skipped: a data file failed to load cleanly')
    return { skipped: 'a data file failed to load cleanly' }
  }

  const now = Date.now()
  const graceMs = settings.reclaimGraceDays * 24 * 60 * 60 * 1000

  for (const record of store.all()) {
    if (record.awaitingImport) continue // never delete what has not been restored yet
    if (record.state === 'running') {
      const entitlement = computeEntitlement({
        deviceId: record.deviceId,
        settings,
        now: new Date(now),
        verifiedEntitlement: verifiedEntitlements.get(record.deviceId)
      })
      if (entitlement.persisted) continue
      try {
        await stopPersistedLab(record.uuid)
      } catch (err) {
        console.error(`Reclaim stop failed for ${record.uuid}:`, err.message)
        continue // leave running, entitlement check retries next sweep
      }
      const stopped = store.findByUuid(record.uuid)
      if (stopped) {
        stopped.state = 'reclaim_grace'
        stopped.lapsedFrom = 'running'
        stopped.reclaimGraceStartedAt = now
        store.set(stopped.deviceId, stopped)
      }
      continue
    }

    if (record.state === 'stopped') {
      const entitlement = computeEntitlement({
        deviceId: record.deviceId,
        settings,
        now: new Date(now),
        verifiedEntitlement: verifiedEntitlements.get(record.deviceId)
      })
      if (!entitlement.persisted) {
        record.state = 'reclaim_grace'
        record.lapsedFrom = 'stopped'
        record.reclaimGraceStartedAt = now
        store.set(record.deviceId, record)
      }
      continue
    }

    if (record.state === 'reclaim_grace') {
      // Paid again: bring it back, without waiting for the owner to open the app.
      if (computeEntitlement({ deviceId: record.deviceId, settings, now: new Date(now), verifiedEntitlement: verifiedEntitlements.get(record.deviceId) }).persisted) {
        try {
          await withServerLock(record.uuid, () => recoverLapsed(record))
        } catch (err) {
          console.error(`Recovery failed for ${record.uuid}, trying again next sweep:`, err.message)
        }
        continue
      }
      if (now - record.reclaimGraceStartedAt < graceMs) continue
      // A machine removed from the fleet took its containers with it. One that
      // merely cannot be reached keeps the record and backups for the next sweep.
      let host = null
      try { host = placement.hostForRecord(record) } catch { /* removed */ }
      if (host) {
        try {
          await hostExec.runOn(host, () => removeContainer(record.containerId))
        } catch (err) {
          console.error(`Reclaim delete postponed for ${record.uuid}:`, err.message)
          continue
        }
      }
      await snapshotStore.deleteSnapshot(record.uuid).catch(() => {})
      usedProjectIds.delete(record.projectId)
      store.remove(record.deviceId)
    }
  }
}

// Undoes a lapse: a server the owner had stopped stays stopped.
async function recoverLapsed (record) {
  const was = record.lapsedFrom
  if (was !== 'stopped') await hostExec.runOn(placement.hostForRecord(record), () => resumeOne(record))
  const fresh = store.findByUuid(record.uuid)
  if (!fresh) return
  fresh.state = was === 'stopped' ? 'stopped' : 'running'
  fresh.reclaimGraceStartedAt = null
  delete fresh.lapsedFrom
  store.set(fresh.deviceId, fresh)
}

// ── Admin: suspend / unsuspend (A2) ─────────────────────────────────────
// Suspend = snapshot, stop, and freeze. Never deletes anything: reclaimSweep
// ignores a suspended record, boot-resume skips it, and provisioning refuses
// it until an admin unsuspends.
async function suspendServer (uuid, adminId) {
  return withServerLock(uuid, async () => {
    const record = store.findByUuid(uuid)
    if (!record) throw new Error('Session not found')
    if (record.state === 'suspended') return record
    if (record.state === 'running') await stopPersistedLab(uuid) // throws, leaving it running, if the snapshot fails
    const fresh = store.findByUuid(uuid)
    fresh.suspendedFrom = record.state
    fresh.state = 'suspended'
    fresh.suspendedAt = Date.now()
    fresh.suspendedBy = adminId || null
    store.set(fresh.deviceId, fresh)
    return fresh
  })
}

function unsuspendServer (uuid) {
  const record = store.findByUuid(uuid)
  if (!record) throw new Error('Session not found')
  if (record.state !== 'suspended') throw new Error('This server is not suspended')
  record.state = 'stopped'
  record.suspendedAt = null
  record.suspendedBy = null
  store.set(record.deviceId, record)
  return record
}

// ── Owner: power actions (U3) ──────────────────────────────────────────
// A lapsed owner must not start the server again: that would give free time and
// restart the countdown to deletion every time.
function assertPlanActive (uuid) {
  const record = store.findByUuid(uuid)
  if (!record) return
  // With the feature off nobody is "persisted", which says nothing about plans.
  if (!settings.persistedLabsEnabled || isDegraded(verifiedEntitlements.STORE_FILE) || isDegraded(SETTINGS_FILE)) return
  if (computeEntitlement({ deviceId: record.deviceId, settings, verifiedEntitlement: verifiedEntitlements.get(record.deviceId) }).persisted) return
  throw Object.assign(new Error('Your plan has ended. Renew it to use this server again.'), { statusCode: 403 })
}

async function startServer (uuid) {
  return withServerLock(uuid, async () => {
    const record = store.findByUuid(uuid)
    if (!record) throw new Error('Session not found')
    if (record.state === 'suspended') throw new Error('This server is suspended. Contact support.')
    if (record.state === 'deleted') throw new Error('Session not found')
    return resumeOne(record)
  })
}

async function restartServer (uuid) {
  return withServerLock(uuid, async () => {
    const record = store.findByUuid(uuid)
    if (!record) throw new Error('Session not found')
    if (record.state === 'suspended') throw new Error('This server is suspended. Contact support.')
    if (record.state === 'deleted') throw new Error('Session not found')
    // Crash recovery: a container that died, was stopped, or vanished while the
    // record still says "running" is brought back (started, or rebuilt from its
    // last backup) instead of failing on a restart of something that is not up.
    if (await containerState(`lab-${record.uuid}`) !== 'running') return resumeOne(record)
    await podman(['restart', record.containerId])
    await waitForSshReady(record.sshPort)
    await runStartHooks(record)
    return record
  })
}

// ── Owner: emergency power actions (the app's Start / Stop / Restart) ───
// These must work when the server is frozen or sshd is dead, so unlike
// stopPersistedLab they never export a snapshot first (that is what hangs on a
// wedged container) and they escalate: polite stop or restart, then kill.
// A stopped container keeps its disk, so nothing is lost; the backup sweep
// still takes the off-machine copies.
const STOP_GRACE_S = 10
async function forceStopServer (uuid) {
  return withServerLock(uuid, async () => {
    const record = store.findByUuid(uuid)
    if (!record || record.state === 'deleted') throw new Error('Session not found')
    if (record.state === 'suspended') throw new Error('This server is suspended. Contact support.')
    if ((await containerState(`lab-${record.uuid}`)) === 'running') {
      try {
        await podman(['stop', '-t', String(STOP_GRACE_S), record.containerId], { timeout: 60_000 })
      } catch {
        await podman(['kill', record.containerId], { timeout: 30_000 })
      }
    }
    usedPorts.delete(record.sshPort)
    await closeFirewallPort(record.sshPort).catch(() => {})
    record.state = 'stopped'
    store.set(record.deviceId, record)
    require('./lab-net').dropServer(record.uuid)
    return record
  })
}

async function forceRestartServer (uuid) {
  return withServerLock(uuid, async () => {
    const record = store.findByUuid(uuid)
    if (!record || record.state === 'deleted') throw new Error('Session not found')
    if (record.state === 'suspended') throw new Error('This server is suspended. Contact support.')
    require('./lab-net').dropServer(record.uuid)
    if ((await containerState(`lab-${record.uuid}`)) === 'running') {
      try {
        await podman(['restart', '-t', String(STOP_GRACE_S), record.containerId], { timeout: 90_000 })
        await waitForSshReady(record.sshPort)
        record.state = 'running'
        record.lastSeenAt = Date.now()
        store.set(record.deviceId, record)
        await runStartHooks(record)
        return record
      } catch {
        // wedged: force it down, then bring it up the normal way below
        await podman(['kill', record.containerId], { timeout: 30_000 }).catch(() => {})
      }
    }
    return resumeOne(record)
  })
}

// Replaces the disk with a fresh, empty system while keeping the same
// address, port and access key. Destructive, so the current disk is backed
// up first and the whole thing is abandoned if that backup fails.
async function reinstallServer (uuid) {
  return withServerLock(uuid, async () => {
    const record = store.findByUuid(uuid)
    if (!record) throw new Error('Session not found')
    if (!['running', 'stopped'].includes(record.state)) throw new Error('This server cannot be reinstalled in its current state')

    const state = await containerState(`lab-${record.uuid}`)
    let safety = null
    if (state !== 'missing') {
      try {
        safety = await exportAndVerify(uuid, record.containerId)
        snapshotLog.recordAttempt({ uuid, status: 'success', key: safety.key, sizeBytes: safety.sizeBytes })
      } catch (err) {
        snapshotLog.recordAttempt({ uuid, status: 'failure', error: `safety backup before reinstall: ${err.message}` })
        throw new Error('Could not save a safety backup first, so nothing was changed.')
      }
      await podman(['stop', record.containerId]).catch(() => {})
      await podman(['rm', '-f', record.containerId]).catch(() => {})
    }
    usedPorts.delete(record.sshPort)
    await closeFirewallPort(record.sshPort).catch(() => {})

    const limits = limitsFor(record.deviceId)
    const projectId = nextProjectId()
    let containerId
    try {
      containerId = await createContainer(record.uuid, record.publicKey, record.sshPort, undefined, limits)
      await assignDiskQuota(containerId, projectId, limits && limits.diskLimit)
      usedPorts.add(record.sshPort)
      await openFirewallPort(record.uuid, record.sshPort)
      await waitForSshReady(record.sshPort)
    } catch (err) {
      usedProjectIds.delete(projectId)
      if (containerId) await podman(['rm', '-f', containerId]).catch(() => {})
      try {
        if (await restoreFromSnapshot(record)) throw new Error(`The reinstall failed (${err.message}). Your server was put back as it was.`)
      } catch (rollbackErr) {
        if (/put back as it was/.test(rollbackErr.message)) throw rollbackErr
        record.state = 'stopped'
        store.set(record.deviceId, record)
        throw new Error(`The reinstall failed and the automatic rollback failed too. Your data is still in backup storage; contact support. (${rollbackErr.message})`)
      }
      throw err
    }

    if (record.projectId && record.projectId !== projectId) usedProjectIds.delete(record.projectId)
    record.containerId = containerId
    record.projectId = projectId
    record.limits = limitSummary(limits)
    record.state = 'running'
    record.lastSeenAt = Date.now()
    store.set(record.deviceId, record)
    await runStartHooks(record)
    return { reinstalled: true, safetyBackupKey: safety ? safety.key : null }
  })
}

// ── User/admin: backups (U7) ────────────────────────────────────────────
async function backupNow (uuid) {
  return withServerLock(uuid, async () => {
    const record = store.findByUuid(uuid)
    if (!record) throw new Error('Session not found')
    if (record.state !== 'running') throw new Error('Start the server before backing it up')
    if (await containerState(`lab-${record.uuid}`) !== 'running') throw new Error('The server is not running right now')
    try {
      const result = await exportAndVerify(uuid, record.containerId)
      snapshotLog.recordAttempt({ uuid, status: 'success', key: result.key, sizeBytes: result.sizeBytes })
      const fresh = store.findByUuid(uuid) || record
      Object.assign(fresh, { lastBackupAt: Date.now(), lastBackupKey: result.key, lastBackupSizeBytes: result.sizeBytes, lastBackupError: null, snapshotKey: result.key })
      store.set(fresh.deviceId, fresh)
      return result
    } catch (err) {
      snapshotLog.recordAttempt({ uuid, status: 'failure', error: `manual backup: ${err.message}` })
      throw err
    }
  })
}

// Replaces the server's disk with a chosen earlier backup. Order matters:
//  1. a safety backup of the CURRENT state (if running) - if that fails,
//     nothing is touched;
//  2. only then is the container replaced;
//  3. if the chosen backup will not restore, the safety backup is restored
//     instead, so the user is never left with an empty server.
async function restoreBackup (uuid, key) {
  return withServerLock(uuid, async () => {
    const record = store.findByUuid(uuid)
    if (!record) throw new Error('Session not found')
    if (!['running', 'stopped'].includes(record.state)) throw new Error('This server cannot be restored in its current state')

    const backups = await snapshotStore.listBackups(uuid)
    const chosen = backups.find(b => b.key === key)
    if (!chosen) throw new Error('Backup not found')

    const state = await containerState(`lab-${record.uuid}`)
    let safety = null
    if (state !== 'missing') {
      try {
        safety = await exportAndVerify(uuid, record.containerId)
        snapshotLog.recordAttempt({ uuid, status: 'success', key: safety.key, sizeBytes: safety.sizeBytes })
      } catch (err) {
        snapshotLog.recordAttempt({ uuid, status: 'failure', error: `safety backup before restore: ${err.message}` })
        throw new Error('Could not save a safety backup first, so nothing was changed.')
      }
      await podman(['stop', record.containerId]).catch(() => {})
      await podman(['rm', '-f', record.containerId]).catch(() => {})
    }
    usedPorts.delete(record.sshPort)
    await closeFirewallPort(record.sshPort).catch(() => {})

    try {
      const restored = await restoreFromSnapshot(record, { onlyBackups: [chosen] })
      return { restored: true, key, safetyBackupKey: safety ? safety.key : null, record: restored }
    } catch (err) {
      // Roll back to the newest backup (the safety one when we made it).
      try {
        const rolled = await restoreFromSnapshot(record)
        if (rolled) throw new Error(`That backup could not be restored (${err.message}). Your server was put back as it was.`)
      } catch (rollbackErr) {
        if (/put back as it was/.test(rollbackErr.message)) throw rollbackErr
        record.state = 'stopped'
        store.set(record.deviceId, record)
        throw new Error(`Restore failed and the automatic rollback failed too. Your data is still in backup storage; contact support. (${rollbackErr.message})`)
      }
      throw err
    }
  })
}

// Rebuilds the container from a fresh backup of its CURRENT state, so the
// server picks up whatever the platform now adds to new containers (for
// example the published port 443 behind its subdomain) without losing data.
// Same safety order as restoreBackup: if the backup fails nothing is touched.
async function recreateServer (uuid) {
  return withServerLock(uuid, async () => {
    const record = store.findByUuid(uuid)
    if (!record) throw new Error('Session not found')
    if (record.state !== 'running') throw new Error('Start the server first, then rebuild it')
    if (await containerState(`lab-${record.uuid}`) !== 'running') throw new Error('The server is not running right now')

    let safety
    try {
      safety = await exportAndVerify(uuid, record.containerId)
      snapshotLog.recordAttempt({ uuid, status: 'success', key: safety.key, sizeBytes: safety.sizeBytes })
    } catch (err) {
      snapshotLog.recordAttempt({ uuid, status: 'failure', error: `backup before rebuild: ${err.message}` })
      throw new Error('Could not back the server up first, so nothing was changed.')
    }
    await podman(['stop', record.containerId]).catch(() => {})
    await podman(['rm', '-f', record.containerId]).catch(() => {})
    usedPorts.delete(record.sshPort)
    await closeFirewallPort(record.sshPort).catch(() => {})

    try {
      const restored = await restoreFromSnapshot(record, { onlyBackups: [{ key: safety.key }] })
      return { rebuilt: true, backupKey: safety.key, record: restored }
    } catch (err) {
      record.state = 'stopped'
      store.set(record.deviceId, record)
      throw new Error(`The rebuild failed (${err.message}). Your data is safe in backup ${safety.key}; start the server to restore it.`)
    }
  })
}

// ── Admin: do backups actually restore? (A6) ───────────────────────────
const backupChecks = createCollection('backup-checks.json')

function countTarEntries (file) {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-tf', file], { stdio: ['ignore', 'pipe', 'pipe'] })
    let entries = 0; let stderr = ''
    child.stdout.on('data', chunk => { for (const b of chunk) if (b === 10) entries++ })
    child.stderr.on('data', c => { stderr += c })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve(entries) : reject(new Error(`tar exited ${code}: ${stderr.trim().slice(0, 200)}`)))
  })
}

// Downloads the newest backup and checks it is a readable archive with files
// in it. This proves the bytes are intact and the archive is valid; it does
// NOT prove a container will boot from it (that is only proven by a real
// restore).
async function verifyBackup (uuid, { counter = countTarEntries } = {}) {
  const backups = await snapshotStore.listBackups(uuid)
  const newest = backups[0]
  if (!newest) return backupChecks.set(uuid, { uuid, at: Date.now(), ok: false, key: null, entries: 0, error: 'No backup exists' })
  const tmp = workFile(`lab-verify-${uuid}.tar`)
  let result
  try {
    await snapshotStore.downloadBackupToFile(newest.key, tmp)
    const entries = await counter(tmp)
    result = { uuid, at: Date.now(), ok: entries > 0, key: newest.key, entries, sizeBytes: newest.sizeBytes, error: entries > 0 ? null : 'Archive is empty' }
  } catch (err) {
    result = { uuid, at: Date.now(), ok: false, key: newest.key, entries: 0, sizeBytes: newest.sizeBytes, error: err.message }
  } finally {
    fs.rm(tmp, { force: true }, () => {})
  }
  return backupChecks.set(uuid, result)
}

function getBackupCheck (uuid) { return backupChecks.get(uuid) }
function allBackupChecks () { return backupChecks.all() }

async function verifySweep (now = Date.now()) {
  if (!settings.backupVerifyEnabled) return { skipped: 'backup verification is switched off' }
  const dueMs = settings.backupVerifyIntervalDays * 86_400_000
  const out = { checked: 0, failed: 0 }
  for (const record of store.all()) {
    if (record.state === 'deleted') continue
    const last = backupChecks.get(record.uuid)
    if (last && now - last.at < dueMs) continue
    const r = await verifyBackup(record.uuid).catch(err => ({ ok: false, error: err.message }))
    out.checked++
    if (!r.ok) out.failed++
  }
  return out
}

// Rebuilds the in-memory id sets from the durable store. Without this a
// restart forgot every saved server's quota project id and could hand the
// same id to a new server.
function reserveFromStore() {
  for (const record of store.all()) {
    if (record.state === 'deleted') continue
    if (record.projectId) reserveProjectId(record.projectId)
  }
}

let backupInFlight = false

// Scheduled backups of every running saved server. Sequential on purpose
// (an export streams a whole disk). A failure is recorded on the record and
// in the snapshot log; it never stops or deletes anything.
async function backupSweep(now = Date.now()) {
  if (backupInFlight) return { skipped: 'previous backup run still going' }
  if (!settings.persistedLabsEnabled) return { skipped: 'persisted labs are switched off' }
  backupInFlight = true
  const results = { ok: 0, failed: 0 }
  try {
    const dueMs = settings.backupIntervalHours * 60 * 60 * 1000
    for (const record of store.all()) {
      if (record.state !== 'running') continue
      if (record.lastBackupAt && now - record.lastBackupAt < dueMs) continue
      let state
      try {
        state = await hostExec.runOn(placement.hostForRecord(record), () => containerState(`lab-${record.uuid}`))
      } catch (err) {
        // One unreachable machine must not stop everyone else's backups.
        snapshotLog.recordAttempt({ uuid: record.uuid, status: 'failure', error: `scheduled backup: ${err.message}` })
        record.lastBackupError = err.message
        record.lastBackupErrorAt = now
        store.set(record.deviceId, record)
        results.failed++
        continue
      }
      if (state !== 'running') continue
      if (busy.has(record.uuid)) continue // someone is already working on this server
      try {
        const result = await withServerLock(record.uuid, () => exportAndVerify(record.uuid, record.containerId))
        snapshotLog.recordAttempt({ uuid: record.uuid, status: 'success', key: result.key, sizeBytes: result.sizeBytes })
        const fresh = store.findByUuid(record.uuid) || record
        fresh.lastBackupAt = now
        fresh.lastBackupKey = result.key
        fresh.lastBackupSizeBytes = result.sizeBytes
        fresh.lastBackupError = null
        fresh.snapshotKey = result.key
        store.set(fresh.deviceId, fresh)
        results.ok++
      } catch (err) {
        snapshotLog.recordAttempt({ uuid: record.uuid, status: 'failure', error: `scheduled backup: ${err.message}` })
        const fresh = store.findByUuid(record.uuid) || record
        fresh.lastBackupError = err.message
        fresh.lastBackupErrorAt = now
        store.set(fresh.deviceId, fresh)
        results.failed++
      }
    }
  } finally {
    backupInFlight = false
  }
  return results
}

function startSweeps(intervalMs) {
  reserveFromStore()
  setInterval(() => backupSweep().catch(err => console.error('Backup sweep failed:', err.message)), intervalMs)
  setInterval(() => verifySweep().catch(err => console.error('Backup verify sweep failed:', err.message)), intervalMs)
  setInterval(() => reclaimSweep().catch(err => console.error('Reclaim sweep failed:', err.message)), intervalMs)
  setInterval(() => resumeRemoteSweep().catch(err => console.error('Remote resume sweep failed:', err.message)), intervalMs)
  setInterval(() => bandwidthSweep().catch(err => console.error('Bandwidth sweep failed:', err.message)), intervalMs)
}

// ── Host routing ─────────────────────────────────────────────────────────
// Every operation on an existing server must run on the machine that holds it.
// These wrappers rebind the functions above (declarations are reassignable and
// all internal calls go through the binding), so no call site changes. A server
// with no hostId lives on the master, exactly as before multi-host.
function onHostOfUuid (fn) {
  return function (uuid, ...rest) {
    const record = store.findByUuid(uuid)
    if (!record) return fn.call(this, uuid, ...rest) // the function reports "not found" itself
    let host
    try { host = placement.hostForRecord(record) } catch (err) { return Promise.reject(err) }
    return hostExec.runOn(host, () => fn.call(this, uuid, ...rest))
  }
}
function onHostOfRecord (fn) {
  return function (record, ...rest) {
    let host
    try { host = placement.hostForRecord(record) } catch (err) { return Promise.reject(err) }
    return hostExec.runOn(host, () => fn.call(this, record, ...rest))
  }
}
stopPersistedLab = onHostOfUuid(stopPersistedLab)
forceDeletePersistedLab = onHostOfUuid(forceDeletePersistedLab)
adminResumeLab = onHostOfUuid(adminResumeLab)
suspendServer = onHostOfUuid(suspendServer)
startServer = onHostOfUuid(startServer)
restartServer = onHostOfUuid(restartServer)
forceStopServer = onHostOfUuid(forceStopServer)
forceRestartServer = onHostOfUuid(forceRestartServer)
reinstallServer = onHostOfUuid(reinstallServer)
backupNow = onHostOfUuid(backupNow)
restoreBackup = onHostOfUuid(restoreBackup)
recreateServer = onHostOfUuid(recreateServer)
verifyBackup = onHostOfUuid(verifyBackup)
exportAndVerify = onHostOfUuid(exportAndVerify)
recordBandwidth = onHostOfUuid(recordBandwidth)
resumeOne = onHostOfRecord(resumeOne)
resumeStoppedContainer = onHostOfRecord(resumeStoppedContainer)
restoreFromSnapshot = onHostOfRecord(restoreFromSnapshot)

module.exports = {
  assertPlanActive,
  withServerLock,
  buildFromImage,
  resumeRemoteSweep,
  provisionPersistedLab,
  stopPersistedLab,
  isPersistedUuid,
  touchPersistedLab,
  forceDeletePersistedLab,
  resumeAllOnBoot,
  adminResumeLab,
  listPersistedLabs,
  reclaimSweep,
  bandwidthSweep,
  startSweeps,
  backupSweep,
  reserveFromStore,
  suspendServer,
  unsuspendServer,
  startServer,
  restartServer,
  forceStopServer,
  forceRestartServer,
  reinstallServer,
  backupNow,
  restoreBackup, recreateServer,
  verifyBackup,
  getBackupCheck,
  allBackupChecks,
  verifySweep,
  onServerStarted,
  limitsFor,
  canSellServer,
  withServerLock
}
