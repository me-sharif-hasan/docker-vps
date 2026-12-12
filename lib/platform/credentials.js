'use strict'

const crypto = require('crypto')
const accounts = require('./accounts')
const passwords = require('./passwords')

// Google and password sign-in for the web panel. Google is linked from the
// app (which proves ownership of the account's server); a password can only
// be set or reset by someone who can also sign in to that Google account.

const MAX_FAILURES = 5
const LOCK_MS = 15 * 60 * 1000
const BAD_LOGIN = 'Email or password is wrong, or there were too many attempts. Try again later.'

function linkGoogle (accountId, { sub, email }) {
  const account = accounts.getById(accountId)
  if (!account) throw new Error('Account not found')
  if (account.googleSub && account.googleSub !== sub) {
    throw new Error('A different Google account is already connected')
  }
  const other = accounts.all().find(a => a.accountId !== accountId &&
    (a.googleSub === sub || (a.emailVerified && a.email === email)))
  let target = account
  if (other) {
    // Registered on the web first: Google proves it is the same person.
    if (other.origin !== 'web' || (other.googleSub && other.googleSub !== sub)) {
      throw new Error('That Google account is already connected to another account')
    }
    target = accounts.merge(other, account)
  }
  target.googleSub = sub
  target.email = email
  target.emailVerified = true
  target.emailPending = null
  return accounts.save(target)
}

// ── Registration on the web panel ──────────────────────────────────────

const SETUP_MS = 72 * 60 * 60 * 1000
const MIN_PASSWORD = 8
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex')
const byEmail = (email) => accounts.all().find(a => a.emailVerified && a.email === email) || null

function createWebAccount (email) {
  const account = accounts.create(null)
  account.origin = 'web'
  account.email = email
  account.emailVerified = true
  return accounts.save(account)
}

// A first Google sign-in on the web. An account already known by that address
// (added by the operator) gets Google connected; otherwise a new one is made.
function registerWithGoogle ({ sub, email }, { allowNew = true } = {}) {
  const clean = String(email || '').trim().toLowerCase()
  let account = byEmail(clean)
  if (account && account.googleSub && account.googleSub !== sub) return null
  if (!account) {
    if (!allowNew || !clean) return null
    account = createWebAccount(clean)
  }
  account.googleSub = sub
  return accounts.save(account)
}

// The operator adds someone who paid in person.
function addByEmail (email) {
  const clean = String(email || '').trim().toLowerCase()
  if (!/^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/.test(clean) || clean.length > 254) throw new Error('Enter a valid email address')
  return byEmail(clean) || createWebAccount(clean)
}

// A one-use link with which the person chooses their own password.
function createSetupToken (accountId, now = Date.now()) {
  const account = accounts.getById(accountId)
  if (!account || !account.emailVerified) throw new Error('That account has no confirmed email')
  const token = crypto.randomBytes(24).toString('base64url')
  account.setup = { hash: sha(token), expiresAt: now + SETUP_MS }
  accounts.save(account)
  return { token, expiresAt: account.setup.expiresAt }
}

async function redeemSetupToken (token, password, now = Date.now()) {
  const wanted = sha(String(token || ''))
  const account = accounts.all().find(a => a.setup && a.setup.hash === wanted && a.setup.expiresAt > now)
  if (!account) throw new Error('This link has expired or was already used. Ask for a new one.')
  if (String(password || '').length < MIN_PASSWORD) throw new Error(`Use at least ${MIN_PASSWORD} characters`)
  const hash = await passwords.hash(password)
  if (!account.setup || account.setup.hash !== wanted) throw new Error('This link has already been used')
  account.setup = null
  account.passwordHash = hash
  account.loginFailures = 0
  account.lockedUntil = null
  accounts.save(account)
  accounts.revokeAllSessions(account.accountId)
  return account
}

async function setPassword (accountId, { sub }, password) {
  const account = accounts.getById(accountId)
  if (!account || !account.googleSub) throw new Error('Connect your Google account first')
  if (account.googleSub !== sub) throw new Error('Use the Google account you connected')
  account.passwordHash = await passwords.hash(password)
  account.loginFailures = 0
  account.lockedUntil = null
  accounts.save(account)
  accounts.revokeAllSessions(accountId)
  return account
}

function findByGoogle ({ sub }) {
  return accounts.all().find(a => a.googleSub === sub) || null
}

let decoyHash = null

// Unknown email, wrong password and locked account all cost one hash and
// answer the same way, so a stranger cannot learn which emails exist.
async function checkPassword (email, password, now = Date.now()) {
  const clean = String(email || '').trim().toLowerCase()
  const account = accounts.all().find(a => a.passwordHash && a.emailVerified && a.email === clean) || null
  if (!account) {
    decoyHash ||= await passwords.hash('decoy-password-never-used')
    await passwords.verify(password, decoyHash)
    throw new Error(BAD_LOGIN)
  }
  const locked = account.lockedUntil && account.lockedUntil > now
  const ok = await passwords.verify(password, account.passwordHash)
  if (locked) throw new Error(BAD_LOGIN)
  if (!ok) {
    account.loginFailures = (account.loginFailures || 0) + 1
    if (account.loginFailures >= MAX_FAILURES) {
      account.loginFailures = 0
      account.lockedUntil = now + LOCK_MS
    }
    accounts.save(account)
    throw new Error(BAD_LOGIN)
  }
  account.loginFailures = 0
  account.lockedUntil = null
  return accounts.save(account)
}

module.exports = { registerWithGoogle, addByEmail, createSetupToken, redeemSetupToken, linkGoogle, setPassword, findByGoogle, checkPassword, BAD_LOGIN, MAX_FAILURES, LOCK_MS }
