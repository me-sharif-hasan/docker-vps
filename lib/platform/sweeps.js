'use strict'

const { settings, saveSettings } = require('../../settings')
const { sessions } = require('../session-store')
const persistedStore = require('../persisted-lab-store')
const verifiedEntitlements = require('../verified-entitlement-store')
const accounts = require('./accounts')
const notifications = require('./notifications')
const billing = require('./billing')
const allowances = require('./allowances')
const nightly = require('../dr/nightly')
const audit = require('./audit')
const outbound = require('./outbound')
const health = require('./health')
const svc = require('./service')
const databases = require('./databases/service')

// Background housekeeping for the platform. Every sweep is independent and
// wrapped so one failing never stops the others.

const DAY = 86_400_000
const DNS_SWEEP_MS = 6 * 60 * 60 * 1000

// U9: tell users things they would want to know. dedupeKey keeps each
// message to once per event.
function notificationSweep (now = Date.now()) {
  let added = 0
  const push = (accountId, n) => { if (notifications.add(accountId, n)) added++ }

  for (const rec of persistedStore.all()) {
    const account = accounts.findByDevice(rec.deviceId)
    if (!account) continue // never opened the panel: nobody to tell

    if (rec.lastBackupError && rec.lastBackupErrorAt) {
      push(account.accountId, { type: 'backup_failed', title: 'A backup failed', body: 'Your latest automatic backup did not complete. We will try again; contact support if this keeps happening.', dedupeKey: `bf-${rec.uuid}-${Math.floor(rec.lastBackupErrorAt / DAY)}` })
    }
    if (rec.state === 'reclaim_grace' && rec.reclaimGraceStartedAt) {
      const deleteOn = new Date(rec.reclaimGraceStartedAt + settings.reclaimGraceDays * DAY).toISOString().slice(0, 10)
      push(account.accountId, { type: 'deletion_scheduled', title: 'Your server will be deleted', body: `Your plan is not active, so your server and its backups will be deleted on ${deleteOn} unless you renew.`, dedupeKey: `del-${rec.uuid}-${rec.reclaimGraceStartedAt}` })
    }
    if (rec.state === 'suspended' && rec.suspendedAt) {
      push(account.accountId, { type: 'suspended', title: 'Your server is suspended', body: 'Your server was suspended. Your data is kept. Open a support ticket to find out more.', dedupeKey: `susp-${rec.uuid}-${rec.suspendedAt}` })
    }
    const verified = verifiedEntitlements.get(rec.deviceId)
    if (verified && verified.active && verified.subscriptionState === 'SUBSCRIPTION_STATE_CANCELED' && verified.expiryTimeMillis && verified.expiryTimeMillis > now && verified.expiryTimeMillis - now < 3 * DAY) {
      push(account.accountId, { type: 'plan_expiring', title: 'Your plan is ending soon', body: `Your plan runs until ${new Date(verified.expiryTimeMillis).toISOString().slice(0, 10)}. Renew in the app to keep your server.`, dedupeKey: `exp-${verified.expiryTimeMillis}` })
    }
  }

  for (const a of accounts.all()) {
    if (a.status === 'deletion_requested' && a.deletionRequestedAt != null) {
      const on = new Date(a.deletionRequestedAt + settings.accountDeletionDelayDays * DAY).toISOString().slice(0, 10)
      push(a.accountId, { type: 'account_deletion', title: 'Account deletion scheduled', body: `Your account and servers will be deleted on ${on}. You can cancel from Account settings before then.`, dedupeKey: `acctdel-${a.deletionRequestedAt}` })
    }
  }
  return { added }
}

// Applies/expires admin grants (A4).
function grantsSweep (now = Date.now()) {
  const result = billing.reconcile(settings, now)
  if (result.added.length || result.removed.length) saveSettings()
  return result
}

// Renews and expires servers given on the web.
function allowanceSweep (now = Date.now()) {
  if (allowances.tick(settings, now)) saveSettings()
}

// Deletes accounts whose delayed deletion is due. Destructive, so OFF until
// settings.accountDeletionSweepEnabled is set. An account is only removed
// after EVERY server it owns was deleted; any failure leaves it for the next
// sweep. Cancelling a Play subscription is the user's own job in Play.
async function deletionSweep ({ deleteSaved, deleteLab }, now = Date.now()) {
  if (!settings.accountDeletionSweepEnabled) return { skipped: 'account deletion sweep is switched off' }
  const out = { deleted: 0, failed: 0 }
  for (const account of accounts.dueForDeletion(settings.accountDeletionDelayDays, now)) {
    let allGone = true
    for (const deviceId of account.deviceIds) {
      const saved = persistedStore.get(deviceId)
      if (saved && saved.state !== 'deleted') {
        try { await deleteSaved(saved.uuid); svc.purgeServerRecords(saved.uuid) } catch (err) { allGone = false; console.error(`Deletion sweep: ${saved.uuid}:`, err.message) }
      }
      for (const s of [...sessions.values()].filter(x => x.deviceId === deviceId)) {
        try { await deleteLab(s.uuid); svc.purgeServerRecords(s.uuid) } catch (err) { allGone = false; console.error(`Deletion sweep: ${s.uuid}:`, err.message) }
      }
    }
    try { await databases.removeForAccount(account.accountId) } catch (err) { allGone = false; console.error(`Deletion sweep: databases of ${account.accountId}:`, err.message) }
    if (!allGone) { out.failed++; continue }
    svc.purgeAccountRecords(account.accountId)
    accounts.remove(account.accountId)
    audit.record({ actor: { type: 'system', id: 'deletion-sweep' }, action: 'account.deleted', target: account.accountId })
    out.deleted++
  }
  return out
}

// Own-domain addresses are served only while DNS still points at the server.
// The owner is told when one stops.
async function dnsSweep ({ resolver, now = Date.now() } = {}) {
  const subdomains = require('./subdomains')
  const out = { checked: 0, lost: 0 }
  if (!settings.domainRoutingEnabled) return out
  for (const entry of subdomains.own()) {
    const was = entry.verified
    const fresh = await subdomains.recheck(entry, { settings, resolver, now })
    out.checked++
    if (!was || !fresh || fresh.verified) continue
    out.lost++
    const rec = persistedStore.findByUuid(entry.uuid)
    const account = rec && accounts.findByDevice(rec.deviceId)
    if (account) notifications.add(account.accountId, { type: 'domain_dns', title: `${entry.name} stopped working`, body: fresh.problem || 'Its DNS record changed.', dedupeKey: `dns-${entry.name}-${Math.floor(now / DAY)}` })
  }
  return out
}

// A9: alert the operator's phone when a NEW problem appears.
let knownProblems = new Set()
async function healthSweep () {
  const h = health.getHealth()
  const current = new Set(h.problems.filter(p => p.level !== 'info').map(p => p.code))
  const fresh = h.problems.filter(p => p.level !== 'info' && !knownProblems.has(p.code))
  knownProblems = current
  for (const p of fresh) await outbound.alert({ title: `ServerKit Labs: ${p.code}`, message: p.message, level: p.level })
  return { problems: h.problems.length, alerted: fresh.length }
}
function _resetHealthMemory () { knownProblems = new Set() }

function start (intervalMs, deps) {
  const run = (name, fn) => setInterval(() => Promise.resolve().then(fn).catch(err => console.error(`${name} sweep failed:`, err.message)), intervalMs)
  run('notification', () => notificationSweep())
  run('grants', () => grantsSweep())
  run('allowances', () => allowanceSweep())
  setImmediate(() => { try { allowanceSweep() } catch (err) { console.error('allowances sweep failed:', err.message) } })
  run('account deletion', () => deletionSweep(deps))
  run('health', () => healthSweep())
  run('platform backup', () => nightly.tick())
  setInterval(() => dnsSweep().catch(err => console.error('dns sweep failed:', err.message)), DNS_SWEEP_MS)
}

module.exports = { notificationSweep, grantsSweep, allowanceSweep, deletionSweep, dnsSweep, healthSweep, _resetHealthMemory, start }
