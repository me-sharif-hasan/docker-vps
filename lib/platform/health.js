'use strict'

const { settings, SETTINGS_FILE } = require('../../settings')
const { isDegraded } = require('../json-store')
const persistedStore = require('../persisted-lab-store')
const verifiedEntitlements = require('../verified-entitlement-store')
const audit = require('./audit')
const admins = require('./admins')

// What an operator needs to know is wrong RIGHT NOW (A9). Each problem has
// a stable code so alerts only fire when a NEW one appears.

function getHealth () {
  const problems = []
  const add = (level, code, message) => problems.push({ level, code, message })

  for (const [name, file] of [['settings', SETTINGS_FILE], ['saved servers', persistedStore.STORE_FILE], ['purchases', verifiedEntitlements.STORE_FILE]]) {
    if (isDegraded(file)) add('critical', `data-${name}`, `The ${name} data file failed to load cleanly. Records may be missing; the damaged file was kept aside. Reclaim sweeps are paused.`)
  }

  const chain = audit.verifyChain()
  if (!chain.ok) add('critical', 'audit-chain', `The audit log was altered or damaged at entry ${chain.brokenAt}.`)

  const persistedOn = settings.persistedLabsEnabled
  if (persistedOn && !(process.env.R2_ACCOUNT_ID && process.env.R2_ACCESS_KEY && process.env.R2_SECRET_KEY && process.env.R2_BUCKET)) {
    add('critical', 'r2-missing', 'Backup storage is not configured, so saved servers cannot be backed up or restored.')
  }

  const failing = persistedStore.all().filter(r => r.state === 'running' && r.lastBackupError)
  if (failing.length) add('warning', 'backups-failing', `${failing.length} server(s) have a failing backup.`)

  if (persistedOn && !process.env.LABS_DATA_KEY) add('warning', 'keys-plaintext', 'Server access keys are stored unencrypted (LABS_DATA_KEY is not set).')
  if (!process.env.ADMIN_KEY && admins.count() === 0) add('critical', 'admin-open', 'No ADMIN_KEY and no named admins: the legacy admin API is open to anyone.')
  if (process.env.ADMIN_KEY && admins.count() > 0 && !process.env.DISABLE_ADMIN_KEY) add('info', 'admin-key-active', 'The shared ADMIN_KEY still works. Set DISABLE_ADMIN_KEY=1 once everyone uses named admin logins.')
  // Machines that host labs (only once something is registered or switched on).
  const hostSummary = require('../hosts/health').summary()
  for (const h of hostSummary.hosts) {
    if (!h.health || (h.hostId !== 'local' && h.state !== 'ready' && h.state !== 'awaiting_oracle')) continue
    if (h.hostId === 'local' && !settings.hostsEnabled) continue // the master's own checks only matter once multi-host is on
    const failed = h.health.checks.filter(c => c.level === 'fail').map(c => c.label)
    if (h.health.status === 'red') add('critical', `host-${h.hostId}`, `${h.name} is not healthy: ${failed.join(', ')}.`)
    else if (h.health.status === 'amber') add('warning', `host-${h.hostId}`, `${h.name} needs attention: ${h.health.checks.filter(c => c.level === 'warn').map(c => c.label).join(', ')}.`)
  }

  if (settings.maintenanceMode) add('info', 'maintenance', 'Maintenance mode is on: new servers are blocked.')
  if (settings.salesPaused) add('info', 'sales-paused', 'Sales are paused: new paid servers are blocked.')

  return { ok: !problems.some(p => p.level === 'critical'), problems, checkedAt: Date.now() }
}

module.exports = { getHealth }
