'use strict'

// The domains a server's owner has said they will use. Listing a domain claims
// nothing: two servers may list the same one. What gets served is decided per
// address, by the DNS proof in ./dns-proof.js (see ./subdomains.js).

const crypto = require('crypto')
const { createCollection } = require('./collection')
const customerIp = require('./customer-ip')
const dnsProof = require('./dns-proof')
const { refusal } = require('./reason')

let domains = createCollection('domains.json')
function _reset () { domains = createCollection('domains.json') }

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/
const DEFAULT_LIMIT = 2

function normalizeHostname (input) {
  const h = String(input || '').trim().toLowerCase().replace(/\.$/, '')
  if (!h || h.length > 253) throw refusal('domain_invalid', 'Enter a valid domain name')
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) throw refusal('domain_is_ip', 'Use a domain name, not an IP address')
  const labels = h.split('.')
  if (labels.length < 2 || !labels.every(l => LABEL.test(l))) throw refusal('domain_invalid', 'Enter a valid domain name')
  if (!/^[a-z]{2,}$/.test(labels[labels.length - 1]) && !labels[labels.length - 1].startsWith('xn--')) throw refusal('domain_invalid', 'Enter a valid domain name')
  return h
}

// Short, stable per-server target: unique per server so a server can later
// move to another node by changing only OUR record.
function targetLabelFor (uuid) {
  return crypto.createHash('sha256').update(`target:${uuid}`).digest('base64url').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10)
}

// Under its own "cname" label: *.cname.<sitesDomain> is a DNS-only record,
// while the lab addresses next to it may sit behind a CDN.
function cnameTargetFor (uuid, sitesDomain) {
  if (!sitesDomain) return null
  return `${targetLabelFor(uuid)}.cname.${sitesDomain}`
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
function find (uuid, hostname) { return domains.find(d => d.uuid === uuid && d.hostname === hostname) }

function add (uuid, accountId, { hostname }, settings) {
  const host = normalizeHostname(hostname)
  if (isUnderPlatformDomain(host, settings)) throw refusal('domain_platform', 'That domain belongs to the platform')
  if (isBlocked(host, settings)) throw refusal('domain_blocked', 'That domain cannot be used')
  if (find(uuid, host)) throw refusal('domain_exists', 'You already added that domain')
  const limit = settings.maxDomainsPerServer || DEFAULT_LIMIT
  if (list(uuid).length >= limit) throw refusal('domain_limit', `A server can have ${limit} domains`, { params: { limit } })

  const rec = {
    domainId: crypto.randomUUID(), uuid, accountId, hostname: host,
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
  const address = customerIp.current(settings)
  return {
    configured: !!target && !!address,
    items: target && address
      ? [{ type: 'A', name: '@', value: address }, { type: 'CNAME', name: '*', value: target }]
      : []
  }
}

// Live DNS check of the domain's two records. [resolver] is injectable for tests.
async function check (d, settings, resolver, now = Date.now()) {
  const target = cnameTargetFor(d.uuid, settings.sitesDomain)
  if (!target) throw refusal('own_not_ready', 'Own domains are not set up yet')
  const result = await dnsProof.checkDomain({ base: d.hostname, target, settings, resolver, now })
  const fresh = domains.get(d.domainId) || d
  fresh.lastCheckAt = now
  fresh.lastCheckResult = result
  if (!result.transient) {
    fresh.verified = result.proven
    if (result.proven && !fresh.verifiedAt) fresh.verifiedAt = now
    fresh.routed = result.root === 'ok'
  }
  domains.set(fresh.domainId, fresh)
  return { domain: fresh, result }
}

module.exports = {
  _reset, list, listAll, get, find, add, remove, removeAllFor, recordsFor, check,
  normalizeHostname, cnameTargetFor, isBlocked, DEFAULT_LIMIT
}
