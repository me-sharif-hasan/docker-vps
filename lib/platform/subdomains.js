'use strict'

const { createCollection } = require('./collection')
const persistedStore = require('../persisted-lab-store')
const instanceNames = require('./instance-names')
const domains = require('./domains')
const dnsProof = require('./dns-proof')
const { reason } = require('./reason')

// Extra, user-chosen addresses of a saved server, each mapped to a port inside
// the server. Two sorts share one list and one limit (the plan's maxSubdomains):
//   platform  <name>.<sitesDomain>, keyed by the label
//   own       a hostname under the owner's domain, keyed by the full hostname
//             and served only while DNS proves it (see ./dns-proof.js)
// Each one is either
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
  constructor (message, statusCode = 400, why = null) { super(message); this.statusCode = statusCode; this.reason = why }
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
  if (LOOKALIKE.some(w => name === w || name.startsWith(`${w}-`) || name.endsWith(`-${w}`))) throw new SubdomainError('That name is not available', 409, reason('name_unavailable'))
  return name
}

function validPort (input) {
  const port = Number(input)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SubdomainError('Port must be between 1 and 65535', 400, reason('port_range'))
  if (BLOCKED_PORTS.has(port)) throw new SubdomainError(`Port ${port} cannot be used`, 400, reason('port_blocked', { port }))
  return port
}

function validMode (input) {
  const mode = input === undefined || input === null ? 'managed' : input
  if (!MODES.includes(mode)) throw new SubdomainError('Mode must be managed or passthrough')
  return mode
}

function requireRoom (uuid, plan) {
  const limit = plan && plan.maxSubdomains ? plan.maxSubdomains : 0
  if (limit <= 0) throw new SubdomainError('Your plan does not include extra addresses', 403, reason('plan_no_addresses'))
  if (list(uuid).length >= limit) throw new SubdomainError(`Your plan allows ${limit} extra addresses`, 403, reason('address_limit', { limit }))
}

function add (uuid, { name, port, mode }, { plan }) {
  requireRoom(uuid, plan)
  const clean = validName(name)
  const p = validPort(port)
  const m = validMode(mode)
  const stale = subs.get(clean)
  if (stale && !live(stale.uuid)) subs.remove(clean) // the old owner's server is gone
  if (isTaken(clean)) throw new SubdomainError('That name is already taken', 409, reason('name_taken'))
  return subs.set(clean, { name: clean, uuid, port: p, mode: m, suspended: false, createdAt: Date.now() })
}

// "" or "@" is the domain itself; otherwise one or more labels under it.
function ownHost (input, base) {
  const label = String(input || '').trim().toLowerCase()
  if (!label || label === '@') return base
  try { return domains.normalizeHostname(`${label}.${base}`) } catch { throw new SubdomainError('Enter a valid name', 400, reason('name_invalid')) }
}

// An address under the owner's domain. Accepted only when DNS already points at
// this server, so nobody can take a name they do not control. A claim left by
// an earlier owner of the DNS is replaced.
async function addOwn (uuid, { domain, name, port, mode }, { plan, settings, resolver, now = Date.now() }) {
  if (!settings.domainRoutingEnabled) throw new SubdomainError('Own domains are not switched on yet', 409, reason('own_off'))
  requireRoom(uuid, plan)
  const record = domains.find(uuid, String(domain || '').toLowerCase())
  if (!record) throw new SubdomainError('Add the domain first', 404, reason('domain_not_added'))
  const host = ownHost(name, record.hostname)
  if (domains.isBlocked(host, settings)) throw new SubdomainError('That name cannot be used', 409, reason('name_blocked'))
  const p = validPort(port)
  const m = validMode(mode)
  const existing = subs.get(host)
  if (existing && existing.uuid === uuid) throw new SubdomainError('You already have that address', 409, reason('address_exists'))
  const proof = await dnsProof.checkHost({ host, base: record.hostname, target: domains.cnameTargetFor(uuid, settings.sitesDomain), settings, resolver, now })
  if (!proof.ok) throw new SubdomainError(proof.problem, 409, proof.reason)
  return subs.set(host, { name: host, domain: record.hostname, uuid, port: p, mode: m, suspended: false, verified: true, problem: null, problemReason: null, lastCheckAt: now, createdAt: now })
}

// Re-reads DNS for one own-domain address. No answer changes nothing.
async function recheck (entry, { settings, resolver, now = Date.now() }) {
  const proof = await dnsProof.checkHost({ host: entry.name, base: entry.domain, target: domains.cnameTargetFor(entry.uuid, settings.sitesDomain), settings, resolver, now })
  const fresh = subs.get(entry.name)
  if (!fresh || fresh.uuid !== entry.uuid || proof.transient) return fresh
  Object.assign(fresh, { verified: proof.ok, problem: proof.ok ? (proof.notice || null) : proof.problem, problemReason: (proof.ok ? proof.noticeReason : proof.reason) || null, lastCheckAt: now })
  return subs.set(fresh.name, fresh)
}

function removeUnder (uuid, base) {
  for (const s of list(uuid)) if (s.domain === base) subs.remove(s.name)
}

function update (uuid, name, { port, mode }) {
  const entry = subs.get(String(name || '').toLowerCase())
  if (!entry || entry.uuid !== uuid) throw new SubdomainError('Address not found', 404, reason('address_not_found'))
  if (port !== undefined) entry.port = validPort(port)
  if (mode !== undefined) entry.mode = validMode(mode)
  return subs.set(entry.name, entry)
}

function remove (uuid, name) {
  const entry = subs.get(String(name || '').toLowerCase())
  if (!entry || entry.uuid !== uuid) throw new SubdomainError('Address not found', 404, reason('address_not_found'))
  subs.remove(entry.name)
  return true
}

// Admin: stop one name from serving without deleting the owner's record.
function setSuspended (name, suspended) {
  const entry = subs.get(String(name || '').toLowerCase())
  if (!entry) throw new SubdomainError('Address not found', 404, reason('address_not_found'))
  entry.suspended = !!suspended
  return subs.set(entry.name, entry)
}

// An own-domain hostname that may be served right now.
function lookupHost (host) {
  const entry = lookup(host)
  if (!entry || !entry.domain || !entry.verified) return null
  return domains.isBlocked(entry.name, require('../../settings').settings) ? null : entry
}

const own = () => all().filter(s => s.domain)

// What the router and the edge proxy consult for every request.
function lookup (name) {
  const entry = holder(String(name || '').toLowerCase())
  return entry && !entry.suspended ? entry : null
}

const all = () => subs.all().filter(s => live(s.uuid))

module.exports = { SubdomainError, MODES, add, addOwn, recheck, removeUnder, update, remove, list, lookup, lookupHost, own, holder, isTaken, setSuspended, all, _reset }
