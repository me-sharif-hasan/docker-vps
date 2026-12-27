'use strict'

const crypto = require('crypto')
const { settings } = require('../../../settings')
const accounts = require('../accounts')
const credentials = require('../credentials')
const google = require('../google-identity')
const { refusal } = require('../reason')
const store = require('./store')
const backup = require('./backup')
const bans = require('./bans')
const mail = require('./mail')
const { engine } = require('./engine')
const { apply } = require('./sweep')
const { plan, sizeState, idleDays, DAY } = require('./policy')
const { FREE, BUILDER, tierOf, limits, devicesOf } = require('./tiers')

// What people and admins can do with databases. Callers pass an "owner"
// ({ accountId, deviceId }) that they have already proven.

const PORT = 5432
const creating = new Set()

accounts.onMerge((from, to) => {
  for (const r of store.filter((x) => x.accountId === from)) store.set(r.id, { ...r, accountId: to })
})

const newPassword = () => crypto.randomBytes(24).toString('base64url')
const isAvailable = () => !!(settings.databasesEnabled && settings.databaseHost && engine())

// The app is known by its device; after a reinstall, Google proves who it is.
async function appOwner (deviceId, idToken = null) {
  if (!idToken) {
    const account = accounts.findByDevice(deviceId)
    return { accountId: account ? account.accountId : null, deviceId }
  }
  const account = credentials.findByGoogle(await google.verifyIdToken(idToken))
  return { accountId: account ? account.accountId : null, deviceId, google: true }
}

function ownedBy ({ accountId, deviceId }) {
  return store.filter((r) => (accountId && r.accountId === accountId) || (deviceId && r.deviceIds.includes(deviceId)))
}

// A device that proved the Google account keeps access without proving again.
function remember (owner) {
  if (!owner.google || !owner.accountId) return
  for (const r of store.filter((x) => x.accountId === owner.accountId && !x.deviceIds.includes(owner.deviceId))) {
    store.set(r.id, { ...r, deviceIds: [...r.deviceIds, owner.deviceId] })
  }
}

function view (record, now = Date.now()) {
  const l = limits(record.tier)
  const free = record.tier === FREE
  return {
    id: record.id,
    database: record.id,
    username: record.id,
    host: settings.databaseHost,
    port: PORT,
    sslRequired: true,
    tier: record.tier,
    state: record.suspended ? 'suspended' : record.state,
    reason: record.suspended ? 'admin' : record.reason,
    usedBytes: record.usedBytes,
    warnBytes: l.warnBytes,
    limitBytes: l.readOnlyBytes,
    warning: record.usedBytes >= l.warnBytes,
    connectionLimit: record.connectionLimit,
    createdAt: record.createdAt,
    lastActiveAt: record.lastActiveAt,
    removedAt: free ? record.lastActiveAt + settings.databaseIdleDeleteDays * DAY : null,
    idleWarning: free && idleDays(record, now) >= settings.databaseIdleWarnDays,
    graceEndsAt: record.lapsedAt ? record.lapsedAt + settings.databaseGraceDays * DAY : null
  }
}

const running = () => {
  const found = engine()
  if (!found) throw refusal('database_unavailable', 'Databases are not available right now', { statusCode: 503 })
  return found
}

function owned (owner, id) {
  const record = ownedBy(owner).find((r) => r.id === id)
  if (!record) throw refusal('database_not_found', 'Database not found', { statusCode: 404 })
  return record
}

function assertMayCreate (account, deviceId, ip) {
  if (!isAvailable()) throw refusal('database_unavailable', 'Databases are not available right now', { statusCode: 503 })
  const devices = [deviceId, ...account.deviceIds]
  if (bans.isBanned(account.accountId) || devices.some((d) => settings.bannedDeviceIds.includes(d)) || settings.bannedIps.includes(ip)) {
    throw refusal('database_banned', 'This account cannot create a database', { statusCode: 403 })
  }
  if (ownedBy({ accountId: account.accountId, deviceId }).length >= 1 || creating.has(account.accountId)) {
    throw refusal('database_limit', 'You already have a database', { statusCode: 409 })
  }
  const tier = tierOf(account.accountId, [deviceId])
  const all = store.all()
  const full = tier === BUILDER
    ? all.filter((r) => r.tier === BUILDER).length >= settings.maxBuilderDatabases
    : all.filter((r) => r.tier === FREE).length >= settings.maxDatabases
  if (full) throw refusal('database_full', 'No databases left right now', { statusCode: 503 })
  if (tier === FREE && all.filter((r) => r.ip === ip).length >= settings.maxDatabasesPerIp) {
    throw refusal('database_limit', 'Too many databases from this network', { statusCode: 409 })
  }
  return tier
}

// [account] must already hold a verified email.
async function createFor (account, { deviceId = null, ip, acceptTerms }) {
  if (acceptTerms !== true) throw refusal('database_terms', 'Accept the terms first', { statusCode: 400 })
  if (!account.emailVerified) throw refusal('database_email', 'Connect your Google account first', { statusCode: 403 })
  const tier = assertMayCreate(account, deviceId, ip)
  const db = running()
  const id = `db_${crypto.randomBytes(6).toString('hex')}`
  const password = newPassword()
  const now = Date.now()
  const record = {
    id, accountId: account.accountId, deviceIds: deviceId ? [deviceId] : [], ip, createdAt: now, termsAcceptedAt: now,
    tier, state: 'creating', reason: null, suspended: false, baselineBytes: 0, usedBytes: 0, sessions: 0,
    lastActiveAt: now, lastCheckedAt: now, warnedAt: null, lapsedAt: null, connectionLimit: limits(tier).connections, lastDumpAt: null
  }
  creating.add(account.accountId)
  store.set(id, record)
  try {
    record.baselineBytes = await db.create({ name: id, password, connectionLimit: record.connectionLimit })
    record.state = 'active'
    store.set(id, record)
    return { ...view(record), password }
  } catch (err) {
    // Keep the record if the leftover cannot be removed, so an admin still sees it.
    try {
      await db.drop(id)
      store.remove(id)
    } catch (cleanup) { console.error(`Database ${id} left behind:`, cleanup.message) }
    console.error(`Database create failed for ${id}:`, err.message)
    throw refusal('database_create_failed', 'The database could not be created. Try again in a minute.', { statusCode: 503 })
  } finally {
    creating.delete(account.accountId)
  }
}

const maskEmail = (email) => email.replace(/^(.)[^@]*/, '$1•••')

// The Google account this phone is already connected to, if any.
function connectedEmail (deviceId) {
  const account = accounts.findByDevice(deviceId)
  return account?.googleSub && account.email ? maskEmail(account.email) : null
}

function disconnect (deviceId) {
  const account = accounts.findByDevice(deviceId)
  if (ownedBy({ accountId: account?.accountId, deviceId }).length) {
    throw refusal('database_limit', 'Delete the database before disconnecting', { statusCode: 409 })
  }
  if (account) accounts.releaseDevice(account.accountId, deviceId)
}

async function createFromApp ({ deviceId, idToken, ip, acceptTerms, purchaseToken }) {
  if (!idToken) {
    const connected = accounts.findByDevice(deviceId)
    if (!connected?.googleSub) throw refusal('database_email', 'Connect your Google account first', { statusCode: 403 })
    return createFor(connected, { deviceId, ip, acceptTerms })
  }
  const identity = await google.verifyIdToken(idToken)
  let account = credentials.findByGoogle(identity)
  // A web registration joins this phone's account, so labs and databases share one sign-in.
  if (!account || account.origin === 'web') {
    const mine = accounts.ensureForDevice(deviceId, purchaseToken)
    account = credentials.findByGoogle(identity)
    if (!account || !mine.googleSub) account = credentials.linkGoogle(mine.accountId, identity)
  }
  return createFor(account, { deviceId, ip, acceptTerms })
}

async function resetPassword (owner, id) {
  const record = owned(owner, id)
  const password = newPassword()
  await running().setPassword(record.id, password)
  return { ...view(record), password }
}

async function appLogin (owner, id) {
  const record = owned(owner, id)
  const password = newPassword()
  const enabled = !record.suspended && record.state !== 'blocked'
  await running().appLogin({ name: record.id, password, enabled })
  return { ...view(record), username: `${record.id}_app`, password }
}

async function destroy (record) {
  await running().drop(record.id)
  store.remove(record.id)
  await backup.forget(record.id)
}

const remove = (owner, id) => destroy(owned(owner, id))

async function removeForAccount (accountId) {
  for (const record of store.filter((r) => r.accountId === accountId)) await destroy(record)
}

// Brings back a database blocked for being unused.
async function restore (owner, id) {
  const record = owned(owner, id)
  const now = Date.now()
  const awake = { ...record, lastActiveAt: now, lastCheckedAt: now, warnedAt: null }
  const next = plan(awake, tierOf(record.accountId, record.deviceIds), now)
  const updated = { ...awake, tier: next.tier, lapsedAt: next.lapsedAt, state: next.state, reason: next.reason }
  await apply(running(), updated)
  store.set(record.id, updated)
  return view(updated)
}

async function emailBackup (owner, id) {
  const record = owned(owner, id)
  if (record.lastDumpAt && Date.now() - record.lastDumpAt < DAY) {
    throw refusal('database_backup_wait', 'A backup was already sent today', { statusCode: 429 })
  }
  try {
    await mail.onRequest(record)
  } catch (err) {
    console.error(`Database ${record.id} backup not mailed:`, err.message)
    throw refusal('database_backup_failed', 'The backup could not be emailed. Try again later.', { statusCode: 503 })
  }
}

async function connections (owner, id) {
  return running().connections(owned(owner, id).id)
}

async function closeConnection (owner, id, pid) {
  return running().terminate(owned(owner, id).id, pid)
}

async function setSuspended (record, suspended) {
  const updated = { ...record, suspended }
  if (!suspended) {
    const state = sizeState(record.usedBytes, limits(record.tier))
    Object.assign(updated, { state, reason: state === 'active' ? null : 'size', lastActiveAt: Date.now(), warnedAt: null })
  }
  await apply(running(), updated)
  store.set(record.id, updated)
}

const list = (owner) => { remember(owner); return ownedBy(owner).map((r) => view(r)) }

module.exports = {
  isAvailable, appOwner, list, view, createFor, createFromApp, resetPassword, remove, removeForAccount, appLogin, connectedEmail, disconnect,
  destroy, restore, emailBackup, connections, closeConnection, setSuspended, devicesOf, running
}
