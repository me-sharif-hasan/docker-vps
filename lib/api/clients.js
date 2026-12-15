'use strict'

const crypto = require('crypto')
const { createCollection } = require('../platform/collection')
const { MICRO } = require('./policy')

// API clients: the companies that provision servers through /api/v1. Each has
// its own credit balance and any number of credential pairs (OAuth2 client
// id + secret) that an admin can create and revoke one by one.
//
// Money is kept as whole micro-credits (1 credit = 1,000,000) so that charging
// per second never drifts with floating point.

let clients = createCollection('api-clients.json')
let keys = createCollection('api-keys.json')
let ledger = createCollection('api-ledger.json')
function _reset () {
  clients = createCollection('api-clients.json')
  keys = createCollection('api-keys.json')
  ledger = createCollection('api-ledger.json')
}

const MAX_CREDIT_CHANGE = 1_000_000 // credits, per entry
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex')
const text = (v, max, what, required = false) => {
  const s = String(v == null ? '' : v).trim()
  if (required && !s) throw new Error(`${what} is required`)
  if (s.length > max) throw new Error(`${what} is too long (max ${max} characters)`)
  return s
}

// ── clients ────────────────────────────────────────────────────────────

function create ({ name, contact = '', policy = {} }, by) {
  const policyMod = require('./policy')
  const overrides = {}
  for (const k of Object.keys(policy || {})) overrides[k] = policy[k]
  policyMod.validate(overrides) // reject bad overrides now, not at first use
  const client = {
    clientId: crypto.randomUUID(),
    name: text(name, 80, 'Name', true),
    contact: text(contact, 200, 'Contact'),
    status: 'active', // 'active' | 'suspended'
    balanceMicro: 0,
    policy: overrides,
    createdAt: Date.now(),
    createdBy: by || null,
    lapsedAt: null // set while the balance is used up
  }
  return clients.set(client.clientId, client)
}

const get = (clientId) => clients.get(clientId)
const all = () => clients.all().sort((a, b) => a.createdAt - b.createdAt)

function update (clientId, patch) {
  const c = clients.get(clientId)
  if (!c) throw new Error('API client not found')
  if ('name' in patch) c.name = text(patch.name, 80, 'Name', true)
  if ('contact' in patch) c.contact = text(patch.contact, 200, 'Contact')
  if ('status' in patch) {
    if (!['active', 'suspended'].includes(patch.status)) throw new Error('status must be active or suspended')
    c.status = patch.status
  }
  if ('policy' in patch) {
    const overrides = patch.policy || {}
    require('./policy').validate(overrides)
    c.policy = overrides
  }
  return clients.set(clientId, c)
}

// ── credits ────────────────────────────────────────────────────────────

const toMicro = (credits) => Math.round(Number(credits) * MICRO)

function record (clientId, type, micro, reason, by) {
  const c = clients.get(clientId)
  const entry = { entryId: crypto.randomUUID(), clientId, at: Date.now(), type, micro, balanceAfterMicro: c.balanceMicro, reason: reason || null, by: by || null }
  ledger.set(entry.entryId, entry)
  return entry
}

// An admin adds credits (or removes some, with a negative number). A reason is
// mandatory: this is money.
function addCredits (clientId, credits, reason, by) {
  const c = clients.get(clientId)
  if (!c) throw new Error('API client not found')
  const n = Number(credits)
  if (!Number.isFinite(n) || n === 0 || Math.abs(n) > MAX_CREDIT_CHANGE) throw new Error(`credits must be a non-zero number up to ${MAX_CREDIT_CHANGE}`)
  const why = text(reason, 300, 'Reason', true)
  if (why.length < 5) throw new Error('A reason is required (at least 5 characters)')
  c.balanceMicro += toMicro(n)
  if (c.balanceMicro > 0) c.lapsedAt = null
  clients.set(clientId, c)
  return record(clientId, n > 0 ? 'topup' : 'adjustment', toMicro(n), why, by)
}

// Usage charged by the meter. No ledger line per tick: usage is itemised per
// day in usage.js. Returns the new balance.
function debit (clientId, micro) {
  const c = clients.get(clientId)
  if (!c || !micro) return c ? c.balanceMicro : 0
  c.balanceMicro -= micro
  clients.set(clientId, c)
  return c.balanceMicro
}

// Gives back what a failed start or failed provisioning charged.
function refund (clientId, micro, reason) {
  const c = clients.get(clientId)
  if (!c || micro <= 0) return
  c.balanceMicro += micro
  if (c.balanceMicro > 0) c.lapsedAt = null
  clients.set(clientId, c)
  record(clientId, 'refund', micro, reason, 'system')
}

function markLapsed (clientId, at) {
  const c = clients.get(clientId)
  if (c && !c.lapsedAt) { c.lapsedAt = at; clients.set(clientId, c); return true }
  return false
}

function ledgerFor (clientId, { limit = 50, offset = 0 } = {}) {
  const rows = ledger.filter(e => e.clientId === clientId).sort((a, b) => b.at - a.at)
  return { total: rows.length, items: rows.slice(offset, offset + limit) }
}

// ── credentials ────────────────────────────────────────────────────────

const MAX_ACTIVE_KEYS = 20

// The secret is shown once, here, and only its hash is kept.
function createKey (clientId, label, by) {
  if (!clients.get(clientId)) throw new Error('API client not found')
  if (keys.filter(k => k.clientId === clientId && !k.revokedAt).length >= MAX_ACTIVE_KEYS) throw new Error(`A client can have at most ${MAX_ACTIVE_KEYS} active keys. Revoke one first.`)
  const secret = `sks_${crypto.randomBytes(32).toString('base64url')}`
  const key = {
    keyId: `skc_${crypto.randomBytes(12).toString('hex')}`, // the OAuth2 client_id
    clientId,
    label: text(label, 60, 'Label'),
    secretHash: sha(secret),
    createdAt: Date.now(),
    createdBy: by || null,
    revokedAt: null,
    lastUsedAt: null
  }
  keys.set(key.keyId, key)
  return { key, secret }
}

const keyView = (k) => ({ keyId: k.keyId, label: k.label, createdAt: k.createdAt, createdBy: k.createdBy, revokedAt: k.revokedAt, lastUsedAt: k.lastUsedAt })
const keysFor = (clientId) => keys.filter(k => k.clientId === clientId).sort((a, b) => b.createdAt - a.createdAt)
const getKey = (keyId) => keys.get(keyId)

function revokeKey (clientId, keyId, now = Date.now()) {
  const k = keys.get(keyId)
  if (!k || k.clientId !== clientId) throw new Error('Key not found')
  if (!k.revokedAt) { k.revokedAt = now; keys.set(keyId, k) }
  return k
}

// Checks a client id + secret pair in constant time. Returns { client, key } or null.
function authenticate (keyId, secret) {
  const k = keys.get(String(keyId || ''))
  const given = Buffer.from(sha(secret || ''))
  const want = Buffer.from(k ? k.secretHash : sha('no such key'))
  const same = crypto.timingSafeEqual(given, want)
  if (!k || !same || k.revokedAt) return null
  const client = clients.get(k.clientId)
  if (!client) return null
  return { client, key: k }
}

function touchKey (keyId, now = Date.now()) {
  const k = keys.get(keyId)
  if (k && now - (k.lastUsedAt || 0) > 60_000) { k.lastUsedAt = now; keys.set(keyId, k) }
}

module.exports = {
  _reset, MICRO, create, get, all, update, addCredits, debit, refund, markLapsed, ledgerFor,
  createKey, keyView, keysFor, getKey, revokeKey, authenticate, touchKey, toMicro
}
