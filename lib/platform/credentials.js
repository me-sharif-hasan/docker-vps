'use strict'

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
  const taken = accounts.all().some(a => a.accountId !== accountId &&
    (a.googleSub === sub || (a.emailVerified && a.email === email)))
  if (taken) throw new Error('That Google account is already connected to another account')
  account.googleSub = sub
  account.email = email
  account.emailVerified = true
  account.emailPending = null
  return accounts.save(account)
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

module.exports = { linkGoogle, setPassword, findByGoogle, checkPassword, BAD_LOGIN, MAX_FAILURES, LOCK_MS }
