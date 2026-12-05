'use strict'

const { settings } = require('./settings')
const { logProvision } = require('./activity')
const { ensureEgressBlockRules } = require('./firewall-egress')
const { logSessionBandwidth } = require('./bandwidth-history')
const { podman, buildImageIfNeeded, generateSshKeyPair, createContainer, waitForSshReady } = require('./lib/podman-client')
const { usedPorts, getRandomPort, openFirewallPort, closeFirewallPort, reconcileFirewallRules } = require('./lib/firewall-ports')
const { usedProjectIds, nextProjectId, assignDiskQuota } = require('./lib/disk-quota')
const { sessions, deviceSessions } = require('./lib/session-store')
const { getNetIoBytes, getStats, getDetailedStats } = require('./lib/container-stats')
const { MAX_CONCURRENT, FIREWALL_RECONCILE_INTERVAL_MS, PERSISTED_LAB_SWEEP_INTERVAL_MS, ENTITLEMENT_REVERIFY_INTERVAL_MS } = require('./lib/constants')
const { computeEntitlement } = require('./lib/entitlement')
const verifiedEntitlements = require('./lib/verified-entitlement-store')
const { startReverifySweep } = require('./lib/entitlement-reverify')
const persistedLabs = require('./lib/persisted-lab-lifecycle')
const hostExec = require('./lib/hosts/exec')
const placement = require('./lib/hosts/placement')
const { reapOrphans } = require('./lib/orphan-reaper')

// Lifecycle orchestration only - this is the one module that decides policy
// (ban checks, device-session cap, pro vs free duration, teardown ordering).
// It composes podman-client/firewall-ports/disk-quota/session-store/
// container-stats rather than talking to podman or the host directly.

async function provisionContainer(uuid, deviceId, ip, { temporary = false } = {}) {
  if (deviceId && settings.bannedDeviceIds.includes(deviceId)) {
    throw new Error('This device is banned')
  }
  if (ip && settings.bannedIps.includes(ip)) {
    throw new Error('This IP is banned')
  }

  // Entitlement decides which branch of the state machine applies -
  // subscriber / grandfathered-lifetime-pro (still within their free or
  // grace window) gets a persisted lab with no session timer; everyone
  // else (free tier, or lapsed grandfathered) gets the original ephemeral
  // flow below. See lib/entitlement.js for the tier/phase rules.
  const entitlement = computeEntitlement({ deviceId, settings, verifiedEntitlement: deviceId ? verifiedEntitlements.get(deviceId) : null })
  // `temporary` is how a saved-server owner asks for a throwaway lab as well:
  // without it their entitlement always hands back the saved server.
  if (entitlement.persisted && !temporary) {
    return persistedLabs.provisionPersistedLab(deviceId, uuid, ip)
  }

  if (sessions.has(uuid)) {
    throw new Error('UUID already exists')
  }

  if (deviceId) {
    const existingUuid = deviceSessions.get(deviceId)
    const existingSession = existingUuid ? sessions.get(existingUuid) : null
    if (existingSession) {
      // Already has a live session - hand that one back instead of
      // starting a second one. Shaped like a fresh provision's result
      // (sshPort, not port - server.js's route reads result.sshPort).
      const now = Date.now()
      return {
        uuid: existingSession.uuid,
        sshPort: existingSession.sshPort,
        privateKey: existingSession.privateKey,
        user: 'labuser',
        expiresAt: existingSession.expiresAt,
        timeRemainingSeconds: Math.max(0, Math.floor((existingSession.expiresAt - now) / 1000))
      }
    }
    if (existingUuid) deviceSessions.delete(deviceId) // stale, session ended since
  }

  // Admin maintenance switch: blocks NEW free labs only (an existing live
  // session was already handed back above).
  require('./lib/platform/gates').assertAcceptingNew(settings, 'lab')

  // Where this lab runs. With hosts switched off this is always the master.
  const host = placement.pickHost(Date.now(), { lab: true })

  // The long-standing cap on the master's labs, unless the admin set the
  // master's capacity (which placement enforces instead).
  if (hostExec.isLocal(host) && placement.masterLabsFull()) {
    throw new Error('Maximum concurrent sessions reached. Try again later.')
  }

  const release = placement.reserve(host)
  try {
    return await hostExec.runOn(host, () => provisionEphemeralOnHost(host, uuid, deviceId, ip, entitlement, temporary))
  } finally { release() }
}

async function provisionEphemeralOnHost(host, uuid, deviceId, ip, entitlement, temporary) {
  await buildImageIfNeeded()

  const { privateKey, publicKey } = await generateSshKeyPair()
  const range = placement.portRangeFor(host)
  const sshPort = getRandomPort(range.portStart, range.portEnd)
  usedPorts.add(sshPort)

  const projectId = nextProjectId()
  let containerId
  try {
    containerId = await createContainer(uuid, publicKey, sshPort, undefined, undefined, { outboundVia: placement.outboundBindFor(host) })
    await assignDiskQuota(containerId, projectId)
    await openFirewallPort(uuid, sshPort)
    // The container is "running" the instant podman returns, but systemd
    // (dbus, journald, etc.) takes a bit to actually bring sshd up - a
    // client that connects the moment provision() responds can hit a
    // refused/reset connection. Hold the response until sshd is actually
    // accepting, so "fresh provision -> instant Open Dashboard" just works.
    await waitForSshReady(sshPort)
  } catch (err) {
    usedPorts.delete(sshPort)
    usedProjectIds.delete(projectId)
    if (containerId) await podman(['rm', '-f', containerId]).catch(() => {})
    throw err
  }

  // entitlement.durationMinutes already picked free vs lapsed-grandfathered
  // pro duration (see lib/entitlement.js) - isPro here is just for the
  // activity log/dashboard pill, not a duration decision.
  const isPro = entitlement.tier !== 'free'
  // A subscriber's extra throwaway lab gets the paid length, like any Pro perk.
  const temporaryMinutes = entitlement.tier === 'free' ? settings.freeSessionMinutes : settings.proSessionMinutes
  const minutes = temporary ? temporaryMinutes : entitlement.durationMinutes
  const durationMs = minutes * 60 * 1000

  const expiresAt = Date.now() + durationMs
  const session = {
    uuid,
    containerId,
    sshPort,
    projectId,
    privateKey,
    publicKey,
    createdAt: Date.now(),
    expiresAt,
    status: 'running',
    deviceId,
    hostId: host.hostId
  }

  sessions.set(uuid, session)
  if (deviceId) deviceSessions.set(deviceId, uuid)

  const timer = setTimeout(() => destroyContainer(uuid, true), durationMs)
  session.timer = timer

  logProvision({ uuid, deviceId, ip, isPro })

  return {
    uuid,
    sshPort,
    privateKey,
    user: 'labuser',
    expiresAt,
    timeRemainingSeconds: Math.floor(durationMs / 1000)
  }
}

// A session can outlive the in-memory sessions Map (any app restart/deploy
// wipes it, but podman containers keep running) - without this, the normal
// DELETE /labs/:uuid path threw "Session not found" for such a container
// forever, so "End Session" silently did nothing and the lab kept running
// and ticking its original countdown. Find and tear it down by name instead.
async function destroyOrphanedByUuid(uuid) {
  // With only the master this is the original single lookup. With extra hosts
  // the container could be on any of them; "not found" on one means try next.
  let lastErr = new Error('Session not found')
  for (const host of placement.allHosts()) {
    try {
      return await hostExec.runOn(host, () => destroyOrphanedOnThisHost(uuid))
    } catch (err) {
      if (err.hostUnreachable) lastErr = err // it may be there: keep looking, then say so
      else if (err.message !== 'Session not found') throw err
    }
  }
  throw lastErr
}

async function destroyOrphanedOnThisHost(uuid) {
  const containerName = `lab-${uuid}`
  let containerId
  try {
    const { stdout } = await podman(['inspect', containerName, '--format', '{{.Id}}'])
    containerId = stdout.trim()
  } catch {
    throw new Error('Session not found')
  }

  let sshPort = null
  try {
    const { stdout: portOut } = await podman(['inspect', containerName, '--format', '{{(index (index .NetworkSettings.Ports "22/tcp") 0).HostPort}}'])
    sshPort = parseInt(portOut.trim(), 10) || null
  } catch { /* port lookup best-effort */ }

  await podman(['rm', '-f', containerId])
  if (sshPort) {
    usedPorts.delete(sshPort)
    await closeFirewallPort(sshPort)
  }

  return { uuid, destroyed: true, reason: 'orphaned' }
}

async function destroyContainer(uuid, isAutoExpiry = false) {
  // The session knows its host; labs on the master (and orphans, whose host is
  // unknown) take the original path unchanged.
  const session = sessions.get(uuid)
  if (session && placement.idOf(session) !== 'local') {
    return hostExec.runOn(placement.hostForRecord(session), () => destroyContainerHere(uuid, isAutoExpiry))
  }
  return destroyContainerHere(uuid, isAutoExpiry)
}

async function destroyContainerHere(uuid, isAutoExpiry = false) {
  // A persisted lab's "end session" is a snapshot-then-stop, never a
  // destroy - the uuid never lives in the ephemeral `sessions` Map at all,
  // so without this check it would otherwise fall through to
  // destroyOrphanedByUuid below and hard `podman rm -f` someone's disk.
  if (persistedLabs.isPersistedUuid(uuid)) {
    return persistedLabs.stopPersistedLab(uuid)
  }

  const session = sessions.get(uuid)
  if (!session) {
    return destroyOrphanedByUuid(uuid)
  }

  // Clear auto-termination timer if manually destroyed
  if (session.timer && !isAutoExpiry) {
    clearTimeout(session.timer)
  }

  // Capture final bandwidth before teardown - this is the only chance to
  // read it; the container is gone right after. Best-effort: a container
  // that already died on its own (crash, OOM) won't answer `stats`, and
  // that's fine, it just means this session doesn't contribute to the
  // rolling average rather than blocking its own cleanup.
  try {
    const { bytesIn, bytesOut } = await getNetIoBytes(session.containerId)
    logSessionBandwidth({ uuid, bytesIn, bytesOut, durationSeconds: (Date.now() - session.createdAt) / 1000 })
  } catch { /* container unreachable - skip */ }

  // Drop all bookkeeping FIRST, synchronously, before the slow teardown
  // below (podman rm, firewall close - real wall-clock time). Otherwise a
  // provision() racing in on the same deviceId reads sessions/deviceSessions
  // while this container is still "alive" in the map but already mid-
  // teardown (or already gone), and hands back a dead session.
  usedPorts.delete(session.sshPort)
  usedProjectIds.delete(session.projectId)
  sessions.delete(uuid)
  if (session.deviceId && deviceSessions.get(session.deviceId) === uuid) deviceSessions.delete(session.deviceId)

  await podman(['rm', '-f', session.containerId]).catch(() => {})
  await closeFirewallPort(session.sshPort)

  return { uuid, destroyed: true, reason: isAutoExpiry ? 'expired' : 'manual' }
}

function getConnectionDetails(uuid) {
  const persistedRecord = persistedLabs.touchPersistedLab(uuid)
  if (persistedRecord) {
    if (require('./lib/secret-box').isSealed(persistedRecord.privateKey)) {
      throw new Error('This server\'s access key cannot be read. Contact support.')
    }
    return {
      uuid,
      host: placement.publicIpFor(persistedRecord.hostId),
      port: persistedRecord.sshPort,
      user: 'labuser',
      privateKey: persistedRecord.privateKey,
      expiresAt: null,
      timeRemainingSeconds: null,
      status: persistedRecord.state
    }
  }

  const session = sessions.get(uuid)
  if (!session) {
    throw new Error('Session not found')
  }

  const now = Date.now()
  const timeRemainingSeconds = Math.max(0, Math.floor((session.expiresAt - now) / 1000))

  return {
    uuid,
    host: placement.publicIpFor(session.hostId),
    port: session.sshPort,
    user: 'labuser',
    privateKey: session.privateKey,
    expiresAt: session.expiresAt,
    timeRemainingSeconds,
    status: timeRemainingSeconds > 0 ? 'running' : 'expired'
  }
}

async function forceDestroyContainer(containerId) {
  // The admin passes a container id; find which host has it.
  let lastErr
  for (const host of placement.allHosts()) {
    try {
      return await hostExec.runOn(host, () => forceDestroyHere(containerId))
    } catch (err) { lastErr = err }
  }
  throw lastErr
}

async function forceDestroyHere(containerId) {
  const { stdout } = await podman(['inspect', containerId, '--format', '{{.Name}}'])
  const name = stdout.trim().replace(/^\//, '')
  const uuid = name.replace(/^lab-/, '')

  if (persistedLabs.isPersistedUuid(uuid)) {
    return persistedLabs.forceDeletePersistedLab(uuid)
  }

  const session = sessions.get(uuid)
  let sshPort = session ? session.sshPort : null
  if (!sshPort) {
    try {
      const { stdout: portOut } = await podman(['inspect', containerId, '--format', '{{(index (index .NetworkSettings.Ports "22/tcp") 0).HostPort}}'])
      sshPort = parseInt(portOut.trim(), 10) || null
    } catch { /* container may already be gone */ }
  }

  // Only log bandwidth when we have a real session (accurate createdAt for
  // duration). An orphaned container (service restarted, session map wiped)
  // has no reliable start time here, so skip rather than log a bogus rate.
  if (session) {
    try {
      const { bytesIn, bytesOut } = await getNetIoBytes(containerId)
      logSessionBandwidth({ uuid, bytesIn, bytesOut, durationSeconds: (Date.now() - session.createdAt) / 1000 })
    } catch { /* container unreachable - skip */ }
  }

  // Clean up bookkeeping before the slow teardown below - see
  // destroyContainer's comment on why the order matters.
  if (session) {
    if (session.timer) clearTimeout(session.timer)
    usedPorts.delete(session.sshPort)
    usedProjectIds.delete(session.projectId)
    sessions.delete(uuid)
    if (session.deviceId && deviceSessions.get(session.deviceId) === uuid) deviceSessions.delete(session.deviceId)
  }

  await podman(['rm', '-f', containerId])
  if (sshPort) await closeFirewallPort(sshPort)

  return { destroyed: true, containerId, containerName: name }
}

// See lib/orphan-reaper.js: destroys lab containers that outlived their
// session (restart wiped the in-memory timer) once they are older than any
// session could legitimately be. Never throws.
async function reapOrphanedContainers() {
  const results = []
  for (const host of placement.allHosts()) {
    results.push(await hostExec.runOn(host, () => reapOrphansHere(host)))
  }
  return results[0]
}

async function reapOrphansHere(host) {
  try {
    return await reapOrphans({
      settings,
      listContainers: async () => {
        const { stdout } = await podman(['ps', '-a', '--filter', 'name=^lab-', '--format', 'json'])
        return JSON.parse(stdout || '[]').map(i => ({
          name: (i.Names && i.Names[0]) || '',
          createdAtMs: Number(i.Created) * 1000
        }))
      },
      isTracked: (uuid) => sessions.has(uuid) || persistedLabs.isPersistedUuid(uuid),
      destroyByUuid: (uuid) => destroyOrphanedOnThisHost(uuid),
      log: (m) => console.log(m)
    })
  } catch (err) {
    console.error('Orphan sweep failed:', err.message)
  }
}

function isUuidConflict(uuid) {
  return sessions.has(uuid)
}

// Run once at startup (handles state left over from a crash/restart), then
// keep re-reconciling periodically. A one-time run only catches drift that
// existed at process start - a stray ufw rule left behind later (e.g. by a
// raw `podman rm -f` outside the app) would otherwise sit open on the
// internet indefinitely with nothing to notice it.
//
// Deliberately NOT called as a module-load side effect (require()-ing this
// file used to shell out to sudo/podman/ufw immediately) - the caller
// (server.js's start()) invokes this explicitly once the app is up, which
// also means this module can be required in a test without a live host.
// Runs a host-level job on the master and on every ready slave. A slave that
// is unreachable must not stop the others (or the master), so each is isolated.
async function onEveryHost(job) {
  for (const host of placement.allHosts()) {
    try { await hostExec.runOn(host, job) } catch (err) { console.error(`Host ${host.hostId}: ${err.message}`) }
  }
}
const reconcileEverywhere = () => onEveryHost(reconcileFirewallRules)
const egressEverywhere = () => onEveryHost(ensureEgressBlockRules)

function startBackgroundReconciliation() {
  reconcileEverywhere()
  egressEverywhere()
  setInterval(reconcileEverywhere, FIREWALL_RECONCILE_INTERVAL_MS)
  setInterval(egressEverywhere, FIREWALL_RECONCILE_INTERVAL_MS)
  // Persisted labs are meant to run continuously - a restart must not be
  // silent downtime for whatever's running inside (cron jobs etc.) until
  // the owner happens to reopen the app.
  persistedLabs.resumeAllOnBoot().catch(err => console.error('Boot-resume sweep failed:', err.message))
  persistedLabs.startSweeps(PERSISTED_LAB_SWEEP_INTERVAL_MS)
  startReverifySweep(ENTITLEMENT_REVERIFY_INTERVAL_MS)
  // First pass after a minute (lets boot-resume and the sessions Map settle),
  // then every 5 minutes. unref so it never keeps the process alive.
  setTimeout(reapOrphanedContainers, 60 * 1000).unref()
  setInterval(reapOrphanedContainers, FIREWALL_RECONCILE_INTERVAL_MS).unref()
}

module.exports = {
  provisionContainer,
  destroyContainer,
  forceDestroyContainer,
  getConnectionDetails,
  getStats,
  getDetailedStats,
  isUuidConflict,
  startBackgroundReconciliation,
  reapOrphanedContainers
}
