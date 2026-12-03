'use strict'

// Reaps ephemeral lab containers that outlived their session.
//
// Why this exists: an ephemeral session's auto-expiry is an in-memory
// setTimeout. Every app restart/deploy wipes the sessions Map (and so every
// timer) while the podman containers keep running, and nothing re-armed them,
// so such a container ran forever, holding one of the concurrent-lab slots.
//
// Approach: no timers to rebuild. A container tracked by neither the
// sessions Map nor the persisted-lab store is an "orphan". An orphan older
// than the LONGEST session any user could have been given is certainly past
// its lifetime and is destroyed. A younger orphan is left alone and is simply
// picked up by a later sweep once it is old enough.
//
// The cutoff is max(free, pro) because a restart loses whether the owner was
// pro; using the free limit would kill a paying user's session early.
// Persisted labs are never touched here (they live in their own store).

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_REAPED_PER_SWEEP = 10

function cutoffMs (settings) {
  const free = Number(settings.freeSessionMinutes) || 30
  const pro = Number(settings.proSessionMinutes) || 120
  return Math.max(free, pro) * 60 * 1000
}

// deps: { listContainers, destroyByUuid, isTracked, settings, now?, log? }
//   listContainers() -> [{ name, createdAtMs }]
//   destroyByUuid(uuid) -> Promise
//   isTracked(uuid) -> boolean  (in sessions Map or persisted store)
async function reapOrphans (deps) {
  const { listContainers, destroyByUuid, isTracked, settings } = deps
  const now = deps.now ? deps.now() : Date.now()
  const log = deps.log || (() => {})
  const cutoff = cutoffMs(settings)
  const result = { reaped: [], skipped: 0, failed: [] }

  let containers
  try {
    containers = await listContainers()
  } catch (err) {
    log(`orphan sweep: could not list containers: ${err.message}`)
    return result
  }

  for (const c of containers) {
    if (result.reaped.length >= MAX_REAPED_PER_SWEEP) break
    const name = String(c.name || '').replace(/^\//, '')
    const uuid = name.replace(/^lab-/, '')
    // Only ever touch containers that look exactly like ours.
    if (!name.startsWith('lab-') || !UUID_RE.test(uuid)) { result.skipped++; continue }
    if (isTracked(uuid)) { result.skipped++; continue }
    const createdAt = Number(c.createdAtMs)
    // Unknown age -> never guess; leave it for an admin.
    if (!Number.isFinite(createdAt) || createdAt <= 0) { result.skipped++; continue }
    if (now - createdAt < cutoff) { result.skipped++; continue }

    try {
      await destroyByUuid(uuid)
      result.reaped.push(uuid)
      log(`orphan sweep: destroyed ${uuid} (age ${Math.round((now - createdAt) / 60000)} min)`)
    } catch (err) {
      result.failed.push({ uuid, error: err.message })
      log(`orphan sweep: failed to destroy ${uuid}: ${err.message}`)
    }
  }
  return result
}

module.exports = { reapOrphans, cutoffMs, UUID_RE }
