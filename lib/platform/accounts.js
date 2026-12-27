'use strict'

const crypto = require('crypto')
const { createCollection } = require('./collection')
const totp = require('../totp')
const secretBox = require('../secret-box')

// Accounts for paying (and free) users.
//
// Identity model (the user's plan): an account is created from a device and
// grows by proof of purchase. A verified Play purchase token is the unique
// key for a paid account: the same token seen from a new device (reinstall)
// joins that device to the existing account instead of making a second one.
// Email is OPTIONAL and can be linked later; once verified it is shown, and
// 2FA (TOTP) is optional on top. Free users stay as temporary as before.
//
// Record: { accountId, createdAt, deviceIds[], purchaseTokenHashes[],
//   email, emailVerified, emailPending:{email,codeHash,salt,expiresAt,attempts},
//   totp:{ secret, enabled, lastStep, pendingSecret },
//   status:'active'|'deletion_requested', deletionRequestedAt }
//
// Purchase tokens are stored hashed: they are bearer-ish secrets for the
// Play API and the platform only ever needs to compare them.

const EMAIL_CODE_TTL_MS = 15 * 60 * 1000
const MAX_EMAIL_ATTEMPTS = 5

let accounts = createCollection('accounts.json')
let sessions = createCollection('panel-sessions.json')

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex')
const hashToken = (t) => sha(`pt:${t}`)

// Test seam: re-open the files after LABS_DATA_DIR changes.
function _reset () {
  accounts = createCollection('accounts.json')
  sessions = createCollection('panel-sessions.json')
}

function getById (accountId) { return accounts.get(accountId) }
function all () { return accounts.all() }
function findByDevice (deviceId) { return accounts.find(a => a.deviceIds.includes(deviceId)) }
function findByPurchaseToken (token) {
  const h = hashToken(token)
  return accounts.find(a => a.purchaseTokenHashes.includes(h))
}

const save = (account) => accounts.set(account.accountId, account)

const released = (account, deviceId) => !!account.releasedDeviceIds?.includes(deviceId)

// The owner of the phone disconnects it: the account keeps everything, the phone starts over.
function releaseDevice (accountId, deviceId) {
  const account = accounts.get(accountId)
  if (!account) return null
  account.deviceIds = account.deviceIds.filter(d => d !== deviceId)
  account.releasedDeviceIds = [...new Set([...(account.releasedDeviceIds || []), deviceId])]
  for (const s of sessions.filter(x => x.accountId === accountId && x.deviceId === deviceId && !x.revoked)) {
    s.revoked = true; sessions.set(s.sessionId, s)
  }
  return save(account)
}

function create (deviceId) {
  const account = {
    accountId: crypto.randomUUID(),
    createdAt: Date.now(),
    deviceIds: deviceId ? [deviceId] : [],
    purchaseTokenHashes: [],
    email: null,
    emailVerified: false,
    emailPending: null,
    totp: { secret: null, enabled: false, lastStep: 0, pendingSecret: null },
    googleSub: null,
    passwordHash: null,
    status: 'active',
    deletionRequestedAt: null
  }
  return accounts.set(account.accountId, account)
}

// Folds [drop] into [keep] (same person on two devices, proven by a shared
// purchase token). Sessions of the dropped account move over.
const mergeHooks = []
function onMerge (fn) { mergeHooks.push(fn) }

function merge (keep, drop) {
  if (keep.accountId === drop.accountId) return keep
  // Two-factor sign-in must survive whichever side is kept.
  if (!keep.totp.enabled && drop.totp.enabled) keep.totp = drop.totp
  if (drop.origin === 'web') keep.origin = 'web'
  keep.deviceIds = [...new Set([...keep.deviceIds, ...drop.deviceIds])]
  keep.purchaseTokenHashes = [...new Set([...keep.purchaseTokenHashes, ...drop.purchaseTokenHashes])]
  if (!keep.email && drop.email) { keep.email = drop.email; keep.emailVerified = drop.emailVerified }
  if (!keep.googleSub && drop.googleSub) { keep.googleSub = drop.googleSub; keep.passwordHash = drop.passwordHash }
  for (const s of sessions.filter(x => x.accountId === drop.accountId)) {
    s.accountId = keep.accountId
    sessions.set(s.sessionId, s)
  }
  accounts.remove(drop.accountId)
  for (const fn of mergeHooks) fn(drop.accountId, keep.accountId)
  return accounts.set(keep.accountId, keep)
}

// The one entry point used at sign-in. [purchaseToken] comes from the
// device's verified entitlement record, if it has one.
function ensureForDevice (deviceId, purchaseToken = null) {
  let account = findByDevice(deviceId)

  const holder = purchaseToken ? findByPurchaseToken(purchaseToken) : null
  // A released phone must not be pulled back by the Play purchase it still carries.
  const stays = !!holder && released(holder, deviceId)
  if (purchaseToken && !stays) {
    const byToken = holder
    if (byToken && account && byToken.accountId !== account.accountId) {
      account = merge(byToken, account)
    } else if (byToken && !account) {
      byToken.deviceIds.push(deviceId)
      account = accounts.set(byToken.accountId, byToken)
    }
  }
  if (!account) account = create(deviceId)

  if (purchaseToken && !stays) {
    const h = hashToken(purchaseToken)
    if (!account.purchaseTokenHashes.includes(h)) {
      account.purchaseTokenHashes.push(h)
      accounts.set(account.accountId, account)
    }
  }
  return account
}

// Swaps one device of an account for another (admin move after a reinstall).
// The old device is signed out of the panel.
function replaceDevice (accountId, from, to) {
  const account = accounts.get(accountId)
  if (!account) return null
  account.deviceIds = [...new Set(account.deviceIds.map(d => (d === from ? to : d)))]
  for (const s of sessions.filter(x => x.accountId === accountId && x.deviceId === from && !x.revoked)) {
    s.revoked = true; sessions.set(s.sessionId, s)
  }
  return accounts.set(accountId, account)
}

// ── Email (optional, linked later) ─────────────────────────────────────

function beginEmailLink (accountId, email, now = Date.now()) {
  const account = accounts.get(accountId)
  if (!account) throw new Error('Account not found')
  const clean = String(email || '').trim().toLowerCase()
  if (!/^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/.test(clean) || clean.length > 254) {
    throw new Error('Enter a valid email address')
  }
  const other = accounts.find(a => a.email === clean && a.emailVerified && a.accountId !== accountId)
  if (other) throw new Error('That email is already linked to another account')

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
  const salt = crypto.randomBytes(8).toString('hex')
  account.emailPending = { email: clean, codeHash: sha(salt + code), salt, expiresAt: now + EMAIL_CODE_TTL_MS, attempts: 0 }
  accounts.set(accountId, account)
  return { email: clean, code } // caller delivers the code; it is never stored in clear
}

function cancelEmailLink (accountId) {
  const account = accounts.get(accountId)
  if (account && account.emailPending) { account.emailPending = null; accounts.set(accountId, account) }
}

function confirmEmail (accountId, input, now = Date.now()) {
  const account = accounts.get(accountId)
  const p = account && account.emailPending
  if (!p) throw new Error('No email is waiting to be confirmed')
  if (p.expiresAt <= now) { account.emailPending = null; accounts.set(accountId, account); throw new Error('That code has expired') }
  p.attempts++
  if (p.attempts > MAX_EMAIL_ATTEMPTS) { account.emailPending = null; accounts.set(accountId, account); throw new Error('Too many attempts - request a new code') }
  const ok = sha(p.salt + String(input).trim()) === p.codeHash
  if (!ok) { accounts.set(accountId, account); throw new Error('Wrong code') }
  account.email = p.email
  account.emailVerified = true
  account.emailPending = null
  accounts.set(accountId, account)
  return account
}

// ── 2FA (optional) ─────────────────────────────────────────────────────

function beginTotp (accountId) {
  const account = accounts.get(accountId)
  if (!account) throw new Error('Account not found')
  if (account.totp.enabled) throw new Error('Two-factor sign-in is already on')
  const secret = totp.generateSecret()
  account.totp.pendingSecret = secretBox.seal(secret)
  accounts.set(accountId, account)
  return { secret, uri: totp.otpauthUri(secret, account.email || `account-${accountId.slice(0, 8)}`) }
}

function confirmTotp (accountId, input, now = Date.now()) {
  const account = accounts.get(accountId)
  const pending = account && account.totp.pendingSecret
  if (!pending) throw new Error('Start two-factor setup first')
  const secret = secretBox.open(pending)
  if (secretBox.isSealed(secret)) throw new Error('Two-factor secret cannot be read')
  const step = totp.verify(secret, input, now)
  if (step == null) throw new Error('Wrong code')
  account.totp = { secret: pending, enabled: true, lastStep: step, pendingSecret: null }
  accounts.set(accountId, account)
  return account
}

// Replay-safe: a step that was already used is refused.
function checkTotp (accountId, input, now = Date.now()) {
  const account = accounts.get(accountId)
  if (!account || !account.totp.enabled) return false
  const secret = secretBox.open(account.totp.secret)
  if (secretBox.isSealed(secret)) return false
  const step = totp.verify(secret, input, now)
  if (step == null || step <= account.totp.lastStep) return false
  account.totp.lastStep = step
  accounts.set(accountId, account)
  return true
}

function disableTotp (accountId, input, now = Date.now()) {
  if (!checkTotp(accountId, input, now)) throw new Error('Wrong code')
  const account = accounts.get(accountId)
  account.totp = { secret: null, enabled: false, lastStep: 0, pendingSecret: null }
  accounts.set(accountId, account)
}

// ── Deletion (delayed, undoable) ───────────────────────────────────────

function requestDeletion (accountId, now = Date.now()) {
  const account = accounts.get(accountId)
  if (!account) throw new Error('Account not found')
  account.status = 'deletion_requested'
  account.deletionRequestedAt = now
  return accounts.set(accountId, account)
}

function cancelDeletion (accountId) {
  const account = accounts.get(accountId)
  if (!account) throw new Error('Account not found')
  account.status = 'active'
  account.deletionRequestedAt = null
  return accounts.set(accountId, account)
}

function dueForDeletion (delayDays, now = Date.now()) {
  const ms = delayDays * 24 * 3600 * 1000
  return accounts.filter(a => a.status === 'deletion_requested' && a.deletionRequestedAt != null && now - a.deletionRequestedAt >= ms)
}

function remove (accountId) {
  for (const s of sessions.filter(x => x.accountId === accountId)) sessions.remove(s.sessionId)
  return accounts.remove(accountId)
}

// ── Panel sessions (list / revoke) ─────────────────────────────────────

function createSession (accountId, deviceId, { ip = null, userAgent = null } = {}, now = Date.now()) {
  const s = { sessionId: crypto.randomUUID(), accountId, deviceId, createdAt: now, lastSeenAt: now, ip, userAgent: userAgent && String(userAgent).slice(0, 200), revoked: false }
  return sessions.set(s.sessionId, s)
}

function sessionActive (sessionId) {
  const s = sessions.get(sessionId)
  return !!s && !s.revoked
}

function touchSession (sessionId, now = Date.now()) {
  const s = sessions.get(sessionId)
  if (s && !s.revoked && now - s.lastSeenAt > 60_000) { s.lastSeenAt = now; sessions.set(sessionId, s) }
}

function listSessions (accountId) {
  return sessions.filter(s => s.accountId === accountId && !s.revoked).sort((a, b) => b.lastSeenAt - a.lastSeenAt)
}

function revokeSession (accountId, sessionId) {
  const s = sessions.get(sessionId)
  if (!s || s.accountId !== accountId) return false
  s.revoked = true
  sessions.set(sessionId, s)
  return true
}

function revokeAllSessions (accountId, exceptSessionId = null) {
  let n = 0
  for (const s of sessions.filter(x => x.accountId === accountId && !x.revoked && x.sessionId !== exceptSessionId)) {
    s.revoked = true; sessions.set(s.sessionId, s); n++
  }
  return n
}

// What may leave the process.
function publicView (a) {
  return {
    accountId: a.accountId,
    createdAt: a.createdAt,
    email: a.email,
    emailVerified: a.emailVerified,
    emailPending: a.emailPending ? a.emailPending.email : null,
    totpEnabled: a.totp.enabled,
    googleLinked: !!a.googleSub,
    hasPassword: !!a.passwordHash,
    status: a.status,
    deletionRequestedAt: a.deletionRequestedAt,
    deviceCount: a.deviceIds.filter(d => !d.startsWith('web-')).length,
    origin: a.origin || 'app',
    hasPurchase: a.purchaseTokenHashes.length > 0
  }
}

module.exports = {
  _reset, all, getById, save, findByDevice, releaseDevice, findByPurchaseToken, create, merge, onMerge, ensureForDevice, replaceDevice,
  beginEmailLink, cancelEmailLink, confirmEmail, beginTotp, confirmTotp, checkTotp, disableTotp,
  requestDeletion, cancelDeletion, dueForDeletion, remove,
  createSession, sessionActive, touchSession, listSessions, revokeSession, revokeAllSessions,
  publicView
}
