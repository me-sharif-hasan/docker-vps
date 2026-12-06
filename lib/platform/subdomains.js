'use strict'

const { createCollection } = require('./collection')
const persistedStore = require('../persisted-lab-store')
const instanceNames = require('./instance-names')

// Extra, user-chosen addresses of a saved server: <name>.<sitesDomain> mapped
// to a port inside the server. How many a server may have is the plan's
// maxSubdomains. Each one is either
//   managed      the platform ends HTTPS; the app inside speaks plain HTTP
//   passthrough  the platform forwards the encrypted bytes; the app does TLS
// A name is held only while its server exists, and is free again the moment
// it is deleted.

let subs = createCollection('subdomains.json')
function _reset () { subs = createCollection('subdomains.json') }

const MODES = ['managed', 'passthrough']
// Names that borrow trust: sign-in, payment, banks, big brands, our own words.
const LOOKALIKE = [
  'login', 'signin', 'sign-in', 'secure', 'account', 'accounts', 'verify', 'verification', 'billing', 'payment', 'payments', 'wallet', 'bank',
  'paypal', 'stripe', 'google', 'gmail', 'youtube', 'facebook', 'instagram', 'whatsapp', 'apple', 'icloud', 'microsoft', 'office365', 'outlook',
  'amazon', 'netflix', 'binance', 'coinbase', 'metamask', 'github', 'cloudflare', 'serverkit'
]
const BLOCKED_PORTS = new Set([22, 23, 25, 139, 445, 465, 587])

class SubdomainError extends Error {
  constructor (message, statusCode = 400) { super(message); this.statusCode = statusCode }
}

const live = (uuid) => {
  const record = persistedStore.findByUuid(uuid)
  return !!record && record.state !== 'deleted'
}

function holder (name) {
  const entry = subs.get(name)
  return entry && live(entry.uuid) ? entry : null
}

// True when a name is spoken for: a server's own address or another's extra.
function isTaken (name, exceptUuid = null) {
  const own = instanceNames.uuidFor(name)
  if (own && own !== exceptUuid) return true
  const h = holder(name)
  return !!h && h.uuid !== exceptUuid
}

function list (uuid) {
  return subs.filter(s => s.uuid === uuid).sort((a, b) => a.createdAt - b.createdAt)
}

function validName (input) {
  const name = instanceNames.normalise(input) // 3-30 chars, one label, not reserved
  if (LOOKALIKE.some(w => name === w || name.startsWith(`${w}-`) || name.endsWith(`-${w}`))) throw new SubdomainError('That name is not available', 409)
  return name
}

function validPort (input) {
  const port = Number(input)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SubdomainError('Port must be between 1 and 65535')
  if (BLOCKED_PORTS.has(port)) throw new SubdomainError(`Port ${port} cannot be used`)
  return port
}

function validMode (input) {
  const mode = input === undefined || input === null ? 'managed' : input
  if (!MODES.includes(mode)) throw new SubdomainError('Mode must be managed or passthrough')
  return mode
}

function add (uuid, { name, port, mode }, { plan }) {
  const limit = plan && plan.maxSubdomains ? plan.maxSubdomains : 0
  if (limit <= 0) throw new SubdomainError('Your plan does not include extra addresses', 403)
  if (list(uuid).length >= limit) throw new SubdomainError(`Your plan allows ${limit} extra addresses`, 403)
  const clean = validName(name)
  const p = validPort(port)
  const m = validMode(mode)
  const stale = subs.get(clean)
  if (stale && !live(stale.uuid)) subs.remove(clean) // the old owner's server is gone
  if (isTaken(clean)) throw new SubdomainError('That name is already taken', 409)
  return subs.set(clean, { name: clean, uuid, port: p, mode: m, suspended: false, createdAt: Date.now() })
}

function update (uuid, name, { port, mode }) {
  const entry = subs.get(String(name || '').toLowerCase())
  if (!entry || entry.uuid !== uuid) throw new SubdomainError('Address not found', 404)
  if (port !== undefined) entry.port = validPort(port)
  if (mode !== undefined) entry.mode = validMode(mode)
  return subs.set(entry.name, entry)
}

function remove (uuid, name) {
  const entry = subs.get(String(name || '').toLowerCase())
  if (!entry || entry.uuid !== uuid) throw new SubdomainError('Address not found', 404)
  subs.remove(entry.name)
  return true
}

// Admin: stop one name from serving without deleting the owner's record.
function setSuspended (name, suspended) {
  const entry = subs.get(String(name || '').toLowerCase())
  if (!entry) throw new SubdomainError('Address not found', 404)
  entry.suspended = !!suspended
  return subs.set(entry.name, entry)
}

// What the router and the edge proxy consult for every request.
function lookup (name) {
  const entry = holder(String(name || '').toLowerCase())
  return entry && !entry.suspended ? entry : null
}

const all = () => subs.all().filter(s => live(s.uuid))

module.exports = { SubdomainError, MODES, add, update, remove, list, lookup, holder, isTaken, setSuspended, all, _reset }
