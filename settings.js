'use strict'

const fs = require('fs')
const path = require('path')
const { loadJson, saveJson } = require('./lib/json-store')
const { storePath } = require('./lib/store-path')

// Single shared settings.json — both server.js (admin routes) and
// container-manager.js (session duration lookup) need the same live
// object, not two independently-loaded copies that can drift.
const SETTINGS_FILE = storePath('settings.json')

// proDeviceIds = grandfathered lifetime-pro cohort (ad_free_forever buyers).
// subscriberDeviceIds = active serverkit_pro_plus subscribers. Both are
// stand-ins for the real Play purchase/credits verification flow (not wired
// up yet), same as proDeviceIds always was — admin marks a deviceId by hand
// via /api/admin/pro-devices or /api/admin/subscriber-devices.
function applyDefaults (loaded) {
  if (!Array.isArray(loaded.debugWhitelistIps)) loaded.debugWhitelistIps = []
  if (!Array.isArray(loaded.proDeviceIds)) loaded.proDeviceIds = []
  if (!Array.isArray(loaded.subscriberDeviceIds)) loaded.subscriberDeviceIds = []
  if (!Array.isArray(loaded.bannedDeviceIds)) loaded.bannedDeviceIds = []
  if (!Array.isArray(loaded.bannedIps)) loaded.bannedIps = []
  if (typeof loaded.freeSessionMinutes !== 'number') loaded.freeSessionMinutes = 30
  if (typeof loaded.proSessionMinutes !== 'number') loaded.proSessionMinutes = 120
  // How long a lapsed subscriber's/grandfathered user's snapshot is held
  // before it's deleted for good - see lib/persisted-lab-lifecycle.js reclaim sweep.
  if (typeof loaded.reclaimGraceDays !== 'number') loaded.reclaimGraceDays = 30
  // The single global date the lifetime-pro -> serverkit_pro_plus rollout
  // started, driving the 5-month-free + 1-month-grace window for the
  // grandfathered cohort. Must be set for real before launch - this
  // fallback is just so a fresh install doesn't crash.
  if (typeof loaded.rolloutStartedAt !== 'string') loaded.rolloutStartedAt = new Date().toISOString()
  // Kill switch, off by default - see lib/entitlement.js's own comment.
  // Deploying this backend ahead of the app update that understands a
  // persisted lab's response shape must not change behavior for real users
  // on the currently-live app build. Flip this on only once that update has
  // actually shipped.
  if (typeof loaded.persistedLabsEnabled !== 'boolean') loaded.persistedLabsEnabled = false
  // Backups of running saved servers: how often, and how many versions are
  // kept per server (never fewer than 1).
  if (typeof loaded.backupIntervalHours !== 'number' || loaded.backupIntervalHours < 1) loaded.backupIntervalHours = 24
  if (typeof loaded.backupRetention !== 'number' || loaded.backupRetention < 1) loaded.backupRetention = 3
  // Off by default so the currently shipped app keeps working: when on,
  // GET/DELETE /labs/:uuid require an x-device-id header matching the
  // server's owner. Turn on only after the app sends that header.
  if (typeof loaded.requireDeviceHeader !== 'boolean') loaded.requireDeviceHeader = false
  // Platform / App Server switches (all default to "no change from today").
  if (typeof loaded.maintenanceMode !== 'boolean') loaded.maintenanceMode = false // blocks NEW servers only
  if (typeof loaded.salesPaused !== 'boolean') loaded.salesPaused = false // blocks NEW paid servers only
  if (typeof loaded.maxServers !== 'number' || loaded.maxServers < 1) loaded.maxServers = null // null = unlimited
  if (typeof loaded.applyPlanLimits !== 'boolean') loaded.applyPlanLimits = false // see lib/platform/plans.js
  if (typeof loaded.portForwardingEnforced !== 'boolean') loaded.portForwardingEnforced = false // only true once a host layer exists
  if (typeof loaded.forwardPortStart !== 'number') loaded.forwardPortStart = 40000
  if (typeof loaded.forwardPortEnd !== 'number') loaded.forwardPortEnd = 44999
  if (typeof loaded.udpRequestsOpen !== 'boolean') loaded.udpRequestsOpen = false // UDP is a later phase; users cannot even request it until this is on
  if (typeof loaded.domainRoutingEnabled !== 'boolean') loaded.domainRoutingEnabled = false // true only once the HTTPS proxy exists
  if (typeof loaded.sitesDomain !== 'string') loaded.sitesDomain = '' // e.g. labs-sites.example - user sites live here, not on the panel domain
  if (typeof loaded.panelDomain !== 'string') loaded.panelDomain = ''
  // Lets anyone with a Google account register on the web panel. Registering
  // gives nothing by itself: servers are still given or approved by you.
  if (typeof loaded.webSignupEnabled !== 'boolean') loaded.webSignupEnabled = true
  if (typeof loaded.publicIp !== 'string') loaded.publicIp = ''
  // What customers point their own root domain at; empty = publicIp. Old
  // addresses stay accepted until their grace date (lib/platform/customer-ip.js).
  if (typeof loaded.customerIp !== 'string') loaded.customerIp = ''
  if (!Array.isArray(loaded.customerIpPrevious)) loaded.customerIpPrevious = []
  if (!Array.isArray(loaded.blockedDomains)) loaded.blockedDomains = []
  if (typeof loaded.maxDomainsPerServer !== 'number') loaded.maxDomainsPerServer = 2
  if (typeof loaded.accountDeletionDelayDays !== 'number') loaded.accountDeletionDelayDays = 7
  if (typeof loaded.accountDeletionSweepEnabled !== 'boolean') loaded.accountDeletionSweepEnabled = false // destructive: off until you turn it on
  if (typeof loaded.backupVerifyEnabled !== 'boolean') loaded.backupVerifyEnabled = false
  if (typeof loaded.backupVerifyIntervalDays !== 'number' || loaded.backupVerifyIntervalDays < 1) loaded.backupVerifyIntervalDays = 7
  // Multi-host (extra machines running only podman, reached over SSH and an
  // IP Proxy WireGuard hub). OFF by default: with it off every server is placed
  // on the master exactly as before, whatever hosts are registered.
  if (typeof loaded.hostsEnabled !== 'boolean') loaded.hostsEnabled = false
  // How many times its own RAM a machine may promise to servers (limits are ceilings).
  if (typeof loaded.ramOversell !== 'number' || loaded.ramOversell < 1 || loaded.ramOversell > 10) loaded.ramOversell = 2
  if (loaded.masterCapacity !== null && (!Number.isInteger(loaded.masterCapacity) || loaded.masterCapacity < 1)) loaded.masterCapacity = null
  // Where lab traffic LEAVES from on extra hosts: 'all' = every lab through the
  // IP Proxy, 'free' = only free labs (saved servers leave directly), 'open' =
  // no proxy. 'all' is what a freshly set-up host already does.
  if (!['all', 'free', 'open'].includes(loaded.proxyMode)) loaded.proxyMode = 'all'
  // A second IP Proxy being prepared (never used until the admin switches to it)
  // and the one that was replaced (kept so a switch can be undone by hand).
  if (!loaded.proxyCandidate || typeof loaded.proxyCandidate !== 'object') loaded.proxyCandidate = null
  if (!loaded.proxyPrevious || typeof loaded.proxyPrevious !== 'object') loaded.proxyPrevious = null
  // Free user databases (lib/platform/databases). Off until PostgreSQL is set up.
  if (typeof loaded.databasesEnabled !== 'boolean') loaded.databasesEnabled = false
  if (typeof loaded.databaseHost !== 'string') loaded.databaseHost = ''
  if (!Array.isArray(loaded.databaseBans)) loaded.databaseBans = []
  for (const [k, v] of Object.entries({
    databaseWarnMb: 5, databaseReadOnlyMb: 8, databaseBlockMb: 20, databaseConnections: 5,
    databaseBuilderMb: 1024, databaseBuilderConnections: 20, maxDatabases: 200, maxBuilderDatabases: 15, maxDatabasesPerIp: 3,
    databaseGraceDays: 14, databaseIdleWarnDays: 14, databaseIdleBlockDays: 21, databaseIdleDeleteDays: 30, databaseDumpMaxMb: 25
  })) {
    if (!Number.isInteger(loaded[k]) || loaded[k] < 1) loaded[k] = v
  }
  if (!loaded.oracle || typeof loaded.oracle !== 'object') loaded.oracle = {}
  const o = loaded.oracle
  for (const [k, v] of Object.entries({ address: '', sshUser: '', sshKeyPath: '', knownHostsFile: '', hostKeyFingerprint: '', pendingHostKey: '', pendingFingerprint: '', wgInterface: 'wg0', wgPublicKey: '', wgEndpoint: '', publicIp: '', tunnelPrefix: '10.200.0.', bastionTunnelIp: '10.200.0.1', autoConfigure: false })) {
    if (typeof o[k] !== typeof v) o[k] = v
  }
  if (!Number.isInteger(o.sshPort)) o.sshPort = 22
  return loaded
}

function loadSettings () {
  const loaded = loadJson(SETTINGS_FILE, null)
  if (loaded && typeof loaded === 'object') return applyDefaults(loaded)
  return applyDefaults({
    skipDebugPackages: process.env.SKIP_DEBUG_PACKAGES === 'true'
  })
}

const settings = loadSettings()

function saveSettings () {
  saveJson(SETTINGS_FILE, settings)
}

module.exports = { settings, saveSettings, SETTINGS_FILE }
