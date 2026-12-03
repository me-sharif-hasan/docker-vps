'use strict'

const crypto = require('crypto')
const dns = require('dns').promises
const { createCollection } = require('./collection')

// Custom domains (U5). Records + verification only: nothing here routes
// traffic or issues certificates. That needs the proxy layer (Caddy) which
// does not exist yet; routes/internal-routes.js has the endpoint it will
// ask before issuing a certificate.

let domains = createCollection('domains.json')
function _reset () { domains = createCollection('domains.json') }

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/
const TXT_PREFIX = '_serverkit-verify'

function normalizeHostname (input) {
  const h = String(input || '').trim().toLowerCase().replace(/\.$/, '')
  if (!h || h.length > 253) throw new Error('Enter a valid domain name')
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) throw new Error('Use a domain name, not an IP address')
  const labels = h.split('.')
  if (labels.length < 2 || !labels.every(l => LABEL.test(l))) throw new Error('Enter a valid domain name')
  if (!/^[a-z]{2,}$/.test(labels[labels.length - 1]) && !labels[labels.length - 1].startsWith('xn--')) throw new Error('Enter a valid domain name')
  return h
}

// Short, stable per-server target: unique per server so a server can later
// move to another node by changing only OUR record.
function targetLabelFor (uuid) {
  return crypto.createHash('sha256').update(`target:${uuid}`).digest('base64url').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10)
}

function cnameTargetFor (uuid, sitesDomain) {
  if (!sitesDomain) return null
  return `${targetLabelFor(uuid)}.${sitesDomain}`
}

function isUnderPlatformDomain (hostname, settings) {
  return [settings.sitesDomain, settings.panelDomain].filter(Boolean).some(d => hostname === d || hostname.endsWith(`.${d}`))
}

function isBlocked (hostname, settings) {
  return (settings.blockedDomains || []).some(b => hostname === b || hostname.endsWith(`.${b}`))
}

function list (uuid) { return domains.filter(d => d.uuid === uuid).sort((a, b) => a.createdAt - b.createdAt) }
function listAll () { return domains.all() }
function get (domainId) { return domains.get(domainId) }
function findByHostname (hostname) { return domains.find(d => d.hostname === hostname) }

function add (uuid, accountId, { hostname, appPort = null }, settings) {
  const host = normalizeHostname(hostname)
  if (isUnderPlatformDomain(host, settings)) throw new Error('That domain belongs to the platform')
  if (isBlocked(host, settings)) throw new Error('That domain cannot be used')
  if (findByHostname(host)) throw new Error('That domain is already in use')
  if (list(uuid).length >= (settings.maxDomainsPerServer || 5)) throw new Error(`A server can have ${settings.maxDomainsPerServer || 5} domains`)
  if (appPort != null && (!Number.isInteger(appPort) || appPort < 1 || appPort > 65535)) throw new Error('App port must be between 1 and 65535')

  const rec = {
    domainId: crypto.randomUUID(), uuid, accountId, hostname: host, appPort,
    verifyToken: crypto.randomBytes(16).toString('hex'),
    verified: false, verifiedAt: null, routed: false, lastCheckAt: null, lastCheckResult: null,
    createdAt: Date.now()
  }
  return domains.set(rec.domainId, rec)
}

function remove (uuid, domainId) {
  const d = domains.get(domainId)
  if (!d || d.uuid !== uuid) return false
  return domains.remove(domainId)
}

function removeAllFor (uuid) { for (const d of list(uuid)) domains.remove(d.domainId) }

// What the user must create at their DNS provider.
function recordsFor (d, settings) {
  const target = cnameTargetFor(d.uuid, settings.sitesDomain)
  const isApex = d.hostname.split('.').length === 2
  return {
    configured: !!target,
    ownership: { type: 'TXT', host: `${TXT_PREFIX}.${d.hostname}`, value: `serverkit-verify=${d.verifyToken}` },
    routing: target ? { type: 'CNAME', host: d.hostname, value: target } : null,
    apexNote: isApex
      ? 'Root domains usually cannot use CNAME. Use ALIAS/ANAME (or CNAME flattening) if your DNS provider offers it, or an A record to the address below.'
      : null,
    apexAddress: isApex ? (settings.publicIp || null) : null,
    cloudflareNote: 'If you use Cloudflare, set the record to "DNS only" (grey cloud).'
  }
}

const trimDot = (s) => String(s).toLowerCase().replace(/\.$/, '')

// Live DNS check. [resolver] defaults to the system resolver; tests inject one.
async function check (d, settings, resolver = dns, now = Date.now()) {
  const recs = recordsFor(d, settings)
  const result = { ownership: 'missing', routing: recs.configured ? 'missing' : 'not_configured', detail: [] }

  try {
    const txt = (await resolver.resolveTxt(recs.ownership.host)).map(parts => parts.join(''))
    if (txt.includes(recs.ownership.value)) result.ownership = 'ok'
    else result.detail.push('A TXT record exists but its value is different.')
  } catch (err) {
    if (!['ENODATA', 'ENOTFOUND', 'ESERVFAIL', 'ETIMEOUT', 'ECONNREFUSED'].includes(err.code)) throw err
  }

  if (recs.configured) {
    try {
      const cnames = (await resolver.resolveCname(d.hostname)).map(trimDot)
      if (cnames.includes(trimDot(recs.routing.value))) result.routing = 'ok'
      else { result.routing = 'wrong'; result.detail.push(`CNAME points to ${cnames[0]}, expected ${recs.routing.value}.`) }
    } catch (err) {
      if (!['ENODATA', 'ENOTFOUND', 'ESERVFAIL', 'ETIMEOUT', 'ECONNREFUSED'].includes(err.code)) throw err
      if (recs.apexAddress) {
        try {
          const a = await resolver.resolve4(d.hostname)
          if (a.includes(recs.apexAddress)) result.routing = 'ok'
          else { result.routing = 'wrong'; result.detail.push(`A record points to ${a[0]}, expected ${recs.apexAddress}.`) }
        } catch { /* stays missing */ }
      }
    }
  }

  const fresh = domains.get(d.domainId) || d
  fresh.lastCheckAt = now
  fresh.lastCheckResult = result
  if (result.ownership === 'ok' && !fresh.verified) { fresh.verified = true; fresh.verifiedAt = now }
  fresh.routed = result.routing === 'ok'
  domains.set(fresh.domainId, fresh)
  return { domain: fresh, result }
}

// Caddy "ask" gate: a certificate may be issued only for a hostname that is
// a verified, unblocked custom domain of a server that still exists.
function mayIssueCertificate (hostname, settings, serverExists) {
  let host
  try { host = normalizeHostname(hostname) } catch { return false }
  if (isBlocked(host, settings)) return false
  const d = findByHostname(host)
  return !!d && d.verified && serverExists(d.uuid)
}

module.exports = {
  _reset, list, listAll, get, findByHostname, add, remove, removeAllFor, recordsFor, check,
  mayIssueCertificate, normalizeHostname, cnameTargetFor, isBlocked
}
