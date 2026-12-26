'use strict'

const { createCollection } = require('../collection')

// Database records by id. Passwords are never stored: they are shown once, on
// create and on reset.
//
// { id, accountId, deviceIds[], ip, createdAt, termsAcceptedAt, tier, state,
//   reason, suspended, baselineBytes, usedBytes, sessions, lastActiveAt,
//   lastCheckedAt, warnedAt, lapsedAt, connectionLimit, lastDumpAt }

module.exports = createCollection('databases.json')
