'use strict'

const { settings } = require('../../../settings')
const audit = require('../audit')
const store = require('./store')
const backup = require('./backup')
const mail = require('./mail')
const { wasDumping } = require('./dump')
const { engine } = require('./engine')
const { tierOf } = require('./tiers')
const { plan, DAY } = require('./policy')

// Every minute: note who is in use, then bring each database to its plan.

async function apply (db, record) {
  if (record.suspended || record.state === 'blocked') return db.setLogin(record.id, false)
  await db.setLogin(record.id, true)
  await db.setReadOnly(record.id, record.state === 'read_only')
}

// Activity is any new session or an open one. A restart of the server resets
// its counters, which also counts, so a restart never removes anything.
function observe (record, stat, now) {
  const ours = wasDumping(record.id)
  const used = !ours && (stat.open > 0 || stat.sessions !== record.sessions)
  // Time when nothing was checking is not time the database sat unused.
  const gap = now - record.lastCheckedAt > DAY ? now - record.lastCheckedAt : 0
  return {
    ...record,
    usedBytes: Math.max(0, stat.bytes - record.baselineBytes),
    sessions: stat.sessions,
    lastCheckedAt: now,
    lastActiveAt: used ? now : record.lastActiveAt + gap,
    warnedAt: used ? null : record.warnedAt
  }
}

const farewellSent = new Set()

async function removeIdle (db, record) {
  // Once only: a removal that fails is retried every minute.
  if (!farewellSent.has(record.id)) {
    farewellSent.add(record.id)
    try { await mail.farewell(record) } catch (err) { console.error(`Database ${record.id} removed without a backup:`, err.message) }
  }
  await db.drop(record.id)
  store.remove(record.id)
  await backup.forget(record.id)
  audit.record({ actor: { type: 'system', id: 'database-sweep' }, accountId: record.accountId, action: 'database.removed_idle', target: record.id })
}

async function visit (db, record, stat, now) {
  const seen = observe(record, stat, now)
  const next = plan(seen, tierOf(seen.accountId, seen.deviceIds), now)
  if (next.remove && !seen.suspended) { await removeIdle(db, seen); return 'removed' }

  const changed = next.state !== record.state
  const resized = next.connectionLimit !== record.connectionLimit
  const updated = { ...seen, tier: next.tier, lapsedAt: next.lapsedAt, state: next.state, reason: next.reason, connectionLimit: next.connectionLimit }
  if (resized) await db.setConnectionLimit(record.id, next.connectionLimit)
  if (changed && !record.suspended) await apply(db, updated)

  // Someone changed it while the server was answering: leave theirs, redo next time.
  const current = store.get(record.id)
  if (!current) return 'gone'
  if (current !== record) {
    if (current.suspended) await db.setLogin(record.id, false)
    return 'stale'
  }
  store.set(record.id, updated)

  if (next.warn && !current.suspended) {
    store.set(record.id, { ...store.get(record.id), warnedAt: now })
    const days = settings.databaseIdleDeleteDays - settings.databaseIdleWarnDays
    try { await mail.warning(updated, days) } catch (err) { console.error(`Database ${record.id} warning not mailed:`, err.message) }
  }
  return changed ? 'changed' : 'same'
}

let busy = false

async function tick (now = Date.now()) {
  const out = { checked: 0, changed: 0, removed: 0 }
  const db = engine()
  if (!db || busy || !store.size()) return out
  busy = true
  try {
    const stats = await db.stats()
    for (const { id } of store.all()) {
      // Read again: earlier databases may have taken a while (backups).
      const record = store.get(id)
      if (!record || record.state === 'creating' || !stats.has(id)) continue
      out.checked++
      try {
        const result = await visit(db, record, stats.get(record.id), now)
        if (result === 'changed') out.changed++
        if (result === 'removed') out.removed++
      } catch (err) { console.error(`Database sweep ${record.id}:`, err.message) }
    }
  } finally {
    busy = false
  }
  return out
}

function start (intervalMs = 60_000) {
  setInterval(() => tick().catch((err) => console.error('database sweep failed:', err.message)), intervalMs).unref()
}

module.exports = { tick, apply, start }
