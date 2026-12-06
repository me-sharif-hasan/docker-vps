'use strict'

const crypto = require('crypto')
const jwt = require('jsonwebtoken')
const { createCollection } = require('./collection')
const totp = require('../totp')
const secretBox = require('../secret-box')

// Named admins (A10): own login, role, optional 2FA, per-person audit trail.
// Replaces sharing the single ADMIN_KEY. ADMIN_KEY keeps working until
// DISABLE_ADMIN_KEY=1 is set, so the existing admin panel is not broken by
// deploying this.
//
// Roles:  owner (everything, incl. managing admins)  >  support (users,
// servers, tickets, backups, UDP approvals)  >  viewer (read only).

let admins = createCollection('admins.json')
function _reset () { admins = createCollection('admins.json') }

const ROLES = ['owner', 'support', 'viewer']
const RANK = { viewer: 1, support: 2, owner: 3 }
const TOKEN_EXPIRY = '8h'
const MAX_FAILS = 5
const LOCK_MS = 15 * 60 * 1000

function secret () {
  const base = process.env.JWT_SECRET
  if (!base) throw new Error('JWT_SECRET env var not set')
  return `${base}:admin`
}

function hashPassword (password) {
  const salt = crypto.randomBytes(16)
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 })
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`
}

function verifyPassword (password, stored) {
  const [alg, saltHex, hashHex] = String(stored).split('$')
  if (alg !== 'scrypt' || !saltHex || !hashHex) return false
  const expected = Buffer.from(hashHex, 'hex')
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length, { N: 16384, r: 8, p: 1 })
  return crypto.timingSafeEqual(actual, expected)
}

function checkPasswordStrength (password) {
  if (typeof password !== 'string' || password.length < 12) throw new Error('Password must be at least 12 characters')
  if (password.length > 200) throw new Error('Password is too long')
}

function count () { return admins.size() }
function list () { return admins.all().map(publicView) }
function getByUsername (username) { return admins.find(a => a.username === String(username).toLowerCase()) }

function publicView (a) {
  return { adminId: a.adminId, username: a.username, role: a.role, totpEnabled: a.totp.enabled, disabled: a.disabled, createdAt: a.createdAt, lastLoginAt: a.lastLoginAt, githubId: a.githubId || null }
}

function create ({ username, password, role }) {
  const name = String(username || '').trim().toLowerCase()
  if (!/^[a-z0-9._-]{3,32}$/.test(name)) throw new Error('Username must be 3-32 letters, digits, dot, dash or underscore')
  if (!ROLES.includes(role)) throw new Error(`Role must be one of ${ROLES.join(', ')}`)
  checkPasswordStrength(password)
  if (getByUsername(name)) throw new Error('That username is taken')
  const rec = {
    adminId: crypto.randomUUID(), username: name, role, passwordHash: hashPassword(password),
    totp: { secret: null, enabled: false, pendingSecret: null, lastStep: 0 },
    disabled: false, failedLogins: 0, lockedUntil: 0, createdAt: Date.now(), lastLoginAt: null, tokenVersion: 0
  }
  admins.set(rec.adminId, rec)
  return publicView(rec)
}

function ownersLeft (excludingId) {
  return admins.filter(a => a.role === 'owner' && !a.disabled && a.adminId !== excludingId).length
}

function update (adminId, { role, disabled, password }) {
  const a = admins.get(adminId)
  if (!a) throw new Error('Admin not found')
  if (role !== undefined) {
    if (!ROLES.includes(role)) throw new Error(`Role must be one of ${ROLES.join(', ')}`)
    if (a.role === 'owner' && role !== 'owner' && ownersLeft(adminId) === 0) throw new Error('There must always be one active owner')
    a.role = role
  }
  if (disabled !== undefined) {
    if (disabled && a.role === 'owner' && ownersLeft(adminId) === 0) throw new Error('There must always be one active owner')
    a.disabled = !!disabled
  }
  if (password !== undefined) { checkPasswordStrength(password); a.passwordHash = hashPassword(password) }
  a.tokenVersion++ // any change signs the admin out everywhere
  admins.set(adminId, a)
  return publicView(a)
}

function remove (adminId) {
  const a = admins.get(adminId)
  if (!a) throw new Error('Admin not found')
  if (a.role === 'owner' && ownersLeft(adminId) === 0) throw new Error('There must always be one active owner')
  return admins.remove(adminId)
}

// Returns { admin } on success, or { needsTotp: true } if the password was
// right but a TOTP code is required and missing, or throws a deliberately
// vague error.
function login (username, password, totpCode, now = Date.now()) {
  const a = getByUsername(username)
  const fail = () => { throw new Error('Wrong username, password or code') }
  if (!a) { hashPassword(String(password || '')); return fail() } // keep timing similar
  if (a.disabled) return fail()
  if (a.lockedUntil > now) throw new Error('Too many failed attempts. Try again later.')

  if (!verifyPassword(String(password || ''), a.passwordHash)) {
    a.failedLogins++
    if (a.failedLogins >= MAX_FAILS) { a.lockedUntil = now + LOCK_MS; a.failedLogins = 0 }
    admins.set(a.adminId, a)
    return fail()
  }

  if (a.totp.enabled) {
    if (!totpCode) return { needsTotp: true }
    const sec = secretBox.open(a.totp.secret)
    const step = secretBox.isSealed(sec) ? null : totp.verify(sec, totpCode, now)
    if (step == null || step <= a.totp.lastStep) {
      a.failedLogins++
      if (a.failedLogins >= MAX_FAILS) { a.lockedUntil = now + LOCK_MS; a.failedLogins = 0 }
      admins.set(a.adminId, a)
      return fail()
    }
    a.totp.lastStep = step
  }

  a.failedLogins = 0; a.lastLoginAt = now
  admins.set(a.adminId, a)
  return { admin: publicView(a), token: issueToken(a) }
}

function issueToken (a) {
  return jwt.sign({ aid: a.adminId, role: a.role, v: a.tokenVersion }, secret(), { expiresIn: TOKEN_EXPIRY })
}

// Sign-in through GitHub (lib/platform/github-sso.js has already proven who
// the person is and that their numeric GitHub id is on the allowlist). The
// admin record is keyed by that id, never by the login name, because names
// can be renamed and re-registered by someone else. The record gets a random
// password nobody knows, so password sign-in stays impossible for it.
// GitHub is the second factor, so no TOTP step here.
// Role of an enabled admin that was added by GitHub id, or undefined.
function roleForGithub (githubId) {
  const a = admins.find(x => x.githubId === String(githubId) && !x.disabled)
  return a ? a.role : undefined
}

// An owner adds a person by GitHub account (already resolved to the numeric
// id by github-sso.lookupUser). They can sign in with GitHub straight away;
// nothing else is created for them (no password).
function addGithub ({ githubId, login, role }, now = Date.now()) {
  if (!ROLES.includes(role)) throw new Error(`Role must be one of ${ROLES.join(', ')}`)
  const gid = String(githubId)
  if (admins.find(x => x.githubId === gid)) throw new Error('That GitHub account is already an admin')
  const name = `gh-${String(login).toLowerCase().replace(/[^a-z0-9._-]/g, '')}`.slice(0, 40)
  if (getByUsername(name)) throw new Error('That username is taken')
  const rec = {
    adminId: crypto.randomUUID(), username: name, role, githubId: gid, passwordHash: hashPassword(crypto.randomBytes(32).toString('hex')),
    totp: { secret: null, enabled: false, pendingSecret: null, lastStep: 0 },
    disabled: false, failedLogins: 0, lockedUntil: 0, createdAt: now, lastLoginAt: null, tokenVersion: 0
  }
  admins.set(rec.adminId, rec)
  return publicView(rec)
}

function githubLogin ({ githubId, login, role }, now = Date.now()) {
  if (!ROLES.includes(role)) throw new Error('Invalid role for GitHub admin')
  const gid = String(githubId)
  let a = admins.find(x => x.githubId === gid)
  if (a && a.disabled) throw new Error('This admin account is disabled')
  if (!a) {
    const name = `gh-${String(login).toLowerCase().replace(/[^a-z0-9._-]/g, '')}`.slice(0, 40)
    if (getByUsername(name)) throw new Error('That username is taken')
    a = {
      adminId: crypto.randomUUID(), username: name, role, githubId: gid, passwordHash: hashPassword(crypto.randomBytes(32).toString('hex')),
      totp: { secret: null, enabled: false, pendingSecret: null, lastStep: 0 },
      disabled: false, failedLogins: 0, lockedUntil: 0, createdAt: now, lastLoginAt: null, tokenVersion: 0
    }
  } else if (a.role !== role) {
    a.role = role
    a.tokenVersion++ // the allowlist changed this person's role: old sessions end
  }
  a.lastLoginAt = now
  admins.set(a.adminId, a)
  return { admin: publicView(a), token: issueToken(a) }
}

function verifyToken (token) {
  const p = jwt.verify(token, secret())
  const a = admins.get(p.aid)
  if (!a || a.disabled || a.tokenVersion !== p.v) throw new Error('Session is no longer valid')
  return { adminId: a.adminId, username: a.username, role: a.role }
}

function hasRole (admin, minRole) { return (RANK[admin.role] || 0) >= (RANK[minRole] || 99) }

function beginTotp (adminId) {
  const a = admins.get(adminId)
  if (!a) throw new Error('Admin not found')
  if (a.totp.enabled) throw new Error('Two-factor sign-in is already on')
  const sec = totp.generateSecret()
  a.totp.pendingSecret = secretBox.seal(sec)
  admins.set(adminId, a)
  return { secret: sec, uri: totp.otpauthUri(sec, a.username, 'ServerKit Labs Admin') }
}

function confirmTotp (adminId, code, now = Date.now()) {
  const a = admins.get(adminId)
  if (!a || !a.totp.pendingSecret) throw new Error('Start two-factor setup first')
  const sec = secretBox.open(a.totp.pendingSecret)
  if (secretBox.isSealed(sec)) throw new Error('Two-factor secret cannot be read')
  const step = totp.verify(sec, code, now)
  if (step == null) throw new Error('Wrong code')
  a.totp = { secret: a.totp.pendingSecret, enabled: true, pendingSecret: null, lastStep: step }
  admins.set(adminId, a)
  return publicView(a)
}

module.exports = { _reset, ROLES, count, list, getByUsername, create, update, remove, login, githubLogin, roleForGithub, addGithub, verifyToken, hasRole, beginTotp, confirmTotp, hashPassword, verifyPassword }
