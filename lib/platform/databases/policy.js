'use strict'

const { settings } = require('../../../settings')
const { FREE, BUILDER, limits } = require('./tiers')

// What a database should be right now. Pure: the sweep carries it out.
//
// A database is in use when anything connects to it, whether or not its owner
// opens the app. Only free databases are removed for being unused.

const DAY = 86_400_000

function sizeState (usedBytes, { readOnlyBytes, blockBytes }) {
  if (usedBytes >= blockBytes) return 'blocked'
  if (usedBytes >= readOnlyBytes) return 'read_only'
  return 'active'
}

// A lapsed Builder keeps their data, read only, for the grace days.
function tierNow (record, entitled, now) {
  if (entitled === BUILDER) return { tier: BUILDER, lapsedAt: null }
  if (record.tier !== BUILDER) return { tier: FREE, lapsedAt: null }
  const lapsedAt = record.lapsedAt || now
  if (now - lapsedAt < settings.databaseGraceDays * DAY) return { tier: BUILDER, lapsedAt }
  return { tier: FREE, lapsedAt: null }
}

function idleDays (record, now) {
  return Math.floor((now - record.lastActiveAt) / DAY)
}

function plan (record, entitled, now) {
  const { tier, lapsedAt } = tierNow(record, entitled, now)
  const idle = tier === FREE ? idleDays(record, now) : 0
  let state = sizeState(record.usedBytes, limits(tier))
  let reason = state === 'active' ? null : 'size'
  if (lapsedAt && record.usedBytes >= limits(FREE).readOnlyBytes) { state = 'read_only'; reason = 'lapsed' }
  if (idle >= settings.databaseIdleBlockDays) { state = 'blocked'; reason = 'idle' }
  return {
    tier,
    lapsedAt,
    state,
    reason,
    connectionLimit: limits(tier).connections,
    remove: tier === FREE && idle >= settings.databaseIdleDeleteDays,
    warn: tier === FREE && idle >= settings.databaseIdleWarnDays && !record.warnedAt
  }
}

module.exports = { plan, sizeState, idleDays, DAY }
