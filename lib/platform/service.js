'use strict'

const { settings } = require('../../settings')
const { sessions } = require('../session-store')
const persistedStore = require('../persisted-lab-store')
const verifiedEntitlements = require('../verified-entitlement-store')
const { computeEntitlement } = require('../entitlement')
const { listServersForDevice } = require('../panel-servers')
const accounts = require('./accounts')
const plans = require('./plans')
const forwards = require('./forwards')
const domains = require('./domains')
const accessRules = require('./access-rules')
const sshKeys = require('./ssh-keys')
const notifications = require('./notifications')
const tickets = require('./tickets')
// Also teaches plans and account merging about servers given on the web.
require('./allowances')

for (const records of [sshKeys, notifications, tickets]) accounts.onMerge(records.moveAccount)

// Shared glue for the user-panel and admin routes.

const hostIp = () => process.env.HOST_IP || '127.0.0.1'
const serverDeps = () => ({ sessions, persistedStore, host: hostIp() })

// Every server of every device linked to this account.
function serversForAccount (account) {
  const out = []
  for (const deviceId of account.deviceIds) {
    for (const s of listServersForDevice(deviceId, serverDeps())) out.push({ ...s, deviceId })
  }
  return out
}

// The ownership check used by EVERY panel action on a uuid. Unknown or
// someone else's: null (routes answer 404, never 403).
function ownedServer (account, uuid) {
  return serversForAccount(account).find(s => s.uuid === uuid) || null
}

function entitlementFor (deviceId) {
  return computeEntitlement({ deviceId, settings, verifiedEntitlement: verifiedEntitlements.get(deviceId) })
}

// Best plan across the account's devices (a paid device wins over a free one).
function planForAccount (account) {
  let best = null
  for (const deviceId of account.deviceIds) {
    const e = entitlementFor(deviceId)
    const plan = plans.planFor(e, verifiedEntitlements.get(deviceId), deviceId)
    if (!best || (plan.kind === 'server' && best.kind !== 'server')) best = plan
  }
  return best || plans.get('free-lab')
}

function purchaseTokenFor (deviceId) {
  const rec = verifiedEntitlements.get(deviceId)
  return rec && rec.purchaseToken ? rec.purchaseToken : null
}

// What works and what is only saved. The UI must show this honestly.
function capabilities () {
  return {
    portForwarding: !!settings.portForwardingEnforced, // false: forwards are saved as drafts, nothing is opened
    ipRules: !!settings.portForwardingEnforced,
    domainRouting: !!settings.domainRoutingEnabled, // false: DNS checks work, traffic is not routed yet
    udp: !!settings.udpRequestsOpen,
    emailCodes: !!process.env.MAIL_WEBHOOK_URL,
    planLimitsApplied: !!settings.applyPlanLimits
  }
}

function planView (plan) {
  return {
    planId: plan.planId, name: plan.name, kind: plan.kind,
    memoryMb: plan.memoryMb, cpuCores: plan.cpuCores, diskGb: plan.diskGb,
    bandwidthGb: plan.bandwidthGb, maxPorts: plan.maxPorts, maxSubdomains: plan.maxSubdomains || 0, backupRetention: plan.backupRetention
  }
}

function forwardView (f) {
  return { forwardId: f.forwardId, protocol: f.protocol, internalPort: f.internalPort, externalPort: f.externalPort, enabled: f.enabled, status: forwards.statusOf(f, settings.portForwardingEnforced) }
}

function subdomainView (s, sitesDomain) {
  const host = s.domain ? s.name : (sitesDomain ? `${s.name}.${sitesDomain}` : null)
  return { name: s.name, host, domain: s.domain || null, port: s.port, mode: s.mode, suspended: !!s.suspended, waiting: !!s.domain && !s.verified, problem: s.problem || null, problemReason: s.problemReason || null }
}

function subdomainsOverview (uuid, plan) {
  const subs = require('./subdomains')
  const limit = plan && plan.maxSubdomains ? plan.maxSubdomains : 0
  return {
    limit,
    items: subs.list(uuid).map(s => subdomainView(s, settings.sitesDomain)),
    ownDomains: {
      enabled: limit > 0 && !!settings.domainRoutingEnabled,
      limit: limit > 0 ? settings.maxDomainsPerServer : 0,
      items: domains.list(uuid).map(domainView)
    }
  }
}

function domainView (d) {
  return {
    domainId: d.domainId, hostname: d.hostname, verified: d.verified, routed: d.routed,
    lastCheckAt: d.lastCheckAt, lastCheckResult: d.lastCheckResult,
    records: domains.recordsFor(d, settings),
    status: d.verified && d.routed ? 'ready' : 'pending'
  }
}

function keyView (k) {
  return { keyId: k.keyId, label: k.label, type: k.type, fingerprint: k.fingerprint, uuid: k.uuid, addedAt: k.addedAt }
}

function ruleView (r) {
  return { ruleId: r.ruleId, cidr: r.cidr, note: r.note, createdAt: r.createdAt, status: settings.portForwardingEnforced ? 'active' : 'draft' }
}

function ticketSummary (t) {
  return { ticketId: t.ticketId, subject: t.subject, status: t.status, uuid: t.uuid, createdAt: t.createdAt, updatedAt: t.updatedAt, messageCount: t.messages.length }
}

function ticketView (t) {
  return { ...ticketSummary(t), supportAccessUntil: tickets.accessUntil(t), messages: t.messages.map(m => ({ from: m.from, body: m.body, at: m.at })) }
}

// Removes everything the platform keeps about a server (records, not the
// container itself).
function purgeServerRecords (uuid) {
  forwards.removeAllFor(uuid)
  for (const d of domains.list(uuid)) require('./subdomains').removeUnder(uuid, d.hostname)
  domains.removeAllFor(uuid)
  accessRules.removeAllFor(uuid)
}

function purgeAccountRecords (accountId) {
  sshKeys.removeAllForAccount(accountId)
  notifications.removeAllFor(accountId)
  tickets.removeAllFor(accountId)
}

module.exports = {
  hostIp, serverDeps, serversForAccount, ownedServer, entitlementFor, planForAccount, purchaseTokenFor,
  capabilities, planView, forwardView, subdomainView, subdomainsOverview, domainView, keyView, ruleView, ticketSummary, ticketView,
  purgeServerRecords, purgeAccountRecords, accounts
}
