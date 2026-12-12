'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

process.env.JWT_SECRET = 'test-secret'
const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {} }

const persistedStore = require('../lib/persisted-lab-store')
const verifiedEntitlements = require('../lib/verified-entitlement-store')
const { sessions } = require('../lib/session-store')
const { settings } = require('../settings')
const accounts = require('../lib/platform/accounts')
const notifications = require('../lib/platform/notifications')
const billing = require('../lib/platform/billing')
const forwards = require('../lib/platform/forwards')
const outbound = require('../lib/platform/outbound')
const sweeps = require('../lib/platform/sweeps')

const DAY = 86400000
const base = { containerId: 'c', sshPort: 1, projectId: 1, publicKey: 'p', privateKey: 'k', createdAt: 1, lastSeenAt: 1 }

test.beforeEach(() => {
  for (const f of fs.readdirSync(process.env.LABS_DATA_DIR)) if (f !== 'audit.log') fs.rmSync(path.join(process.env.LABS_DATA_DIR, f), { force: true })
  accounts._reset(); notifications._reset(); billing._reset(); forwards._reset()
  sessions.clear(); sweeps._resetHealthMemory()
})
test.afterEach(() => {
  for (const d of ['d1', 'd2']) { persistedStore.remove(d); verifiedEntitlements.remove(d) }
  settings.accountDeletionSweepEnabled = false
  settings.subscriberDeviceIds = settings.subscriberDeviceIds.filter(x => x !== 'gd')
  outbound._setFetch(null); delete process.env.ALERT_WEBHOOK_URL
})

test('notifications: backup failure, deletion warning, suspension, expiring plan - once each', () => {
  const acc = accounts.ensureForDevice('d1')
  const now = Date.now()
  persistedStore.set('d1', { ...base, deviceId: 'd1', uuid: 'u1', state: 'running', lastBackupError: 'x', lastBackupErrorAt: now })
  verifiedEntitlements.set('d1', { kind: 'subscription', active: true, subscriptionState: 'SUBSCRIPTION_STATE_CANCELED', expiryTimeMillis: now + 2 * DAY })
  assert.equal(sweeps.notificationSweep(now).added, 2)
  assert.equal(sweeps.notificationSweep(now).added, 0) // dedupe

  persistedStore.set('d1', { ...base, deviceId: 'd1', uuid: 'u1', state: 'reclaim_grace', reclaimGraceStartedAt: now })
  assert.equal(sweeps.notificationSweep(now).added, 1)
  persistedStore.set('d1', { ...base, deviceId: 'd1', uuid: 'u1', state: 'suspended', suspendedAt: now })
  assert.equal(sweeps.notificationSweep(now).added, 1)
  const types = notifications.list(acc.accountId).map(n => n.type).sort()
  assert.deepEqual(types, ['backup_failed', 'deletion_scheduled', 'plan_expiring', 'suspended'])
})

test('notifications: nobody to tell when the device has no account; a plan far from expiry is quiet', () => {
  persistedStore.set('d1', { ...base, deviceId: 'd1', uuid: 'u1', state: 'suspended', suspendedAt: 1 })
  assert.equal(sweeps.notificationSweep().added, 0)
  accounts.ensureForDevice('d1')
  verifiedEntitlements.set('d1', { kind: 'subscription', active: true, expiryTimeMillis: Date.now() + 30 * DAY })
  persistedStore.set('d1', { ...base, deviceId: 'd1', uuid: 'u1', state: 'running' })
  assert.equal(sweeps.notificationSweep().added, 0)
})

test('notifications: scheduled account deletion is announced with the date', () => {
  const acc = accounts.ensureForDevice('d1')
  accounts.requestDeletion(acc.accountId, Date.now())
  assert.equal(sweeps.notificationSweep().added, 1)
  assert.match(notifications.list(acc.accountId)[0].body, /deleted on \d{4}-\d{2}-\d{2}/)
})

test('grantsSweep applies and expires grants', () => {
  billing.createGrant({ deviceId: 'gd', days: 1, reason: 'goodwill credit' }, 'adm', Date.now())
  assert.deepEqual(sweeps.grantsSweep(Date.now() + 1000).added, ['gd'])
  assert.deepEqual(sweeps.grantsSweep(Date.now() + 3 * DAY).removed, ['gd'])
})

test('deletionSweep: does nothing while switched off', async () => {
  const acc = accounts.ensureForDevice('d1'); accounts.requestDeletion(acc.accountId, 0)
  persistedStore.set('d1', { ...base, deviceId: 'd1', uuid: 'u1', state: 'running' })
  const r = await sweeps.deletionSweep({ deleteSaved: async () => assert.fail('must not delete'), deleteLab: async () => assert.fail('must not delete') })
  assert.match(r.skipped, /switched off/)
  assert.ok(accounts.getById(acc.accountId))
})

test('deletionSweep: deletes servers and account when due; keeps everything when not yet due', async () => {
  settings.accountDeletionSweepEnabled = true
  const due = accounts.ensureForDevice('d1'); accounts.requestDeletion(due.accountId, Date.now() - 8 * DAY)
  const notYet = accounts.ensureForDevice('d2'); accounts.requestDeletion(notYet.accountId, Date.now() - 1 * DAY)
  persistedStore.set('d1', { ...base, deviceId: 'd1', uuid: 'u1', state: 'running' })
  persistedStore.set('d2', { ...base, deviceId: 'd2', uuid: 'u2', state: 'running' })
  sessions.set('lab-x', { uuid: 'lab-x', deviceId: 'd1', expiresAt: Date.now() + 1000 })
  forwards._reset()
  const deleted = []
  const r = await sweeps.deletionSweep({ deleteSaved: async (u) => { deleted.push(u); persistedStore.remove('d1') }, deleteLab: async (u) => { deleted.push(u) } })
  assert.deepEqual(r, { deleted: 1, failed: 0 })
  assert.deepEqual(deleted.sort(), ['lab-x', 'u1'])
  assert.equal(accounts.getById(due.accountId), null)
  assert.ok(accounts.getById(notYet.accountId)); assert.ok(persistedStore.get('d2'))
})

test('deletionSweep: if one server fails to delete, the account is kept for the next run', async () => {
  settings.accountDeletionSweepEnabled = true
  const acc = accounts.ensureForDevice('d1'); accounts.requestDeletion(acc.accountId, Date.now() - 10 * DAY)
  persistedStore.set('d1', { ...base, deviceId: 'd1', uuid: 'u1', state: 'running' })
  const r = await sweeps.deletionSweep({ deleteSaved: async () => { throw new Error('R2 down') }, deleteLab: async () => {} })
  assert.deepEqual(r, { deleted: 0, failed: 1 })
  assert.ok(accounts.getById(acc.accountId))
})

test('healthSweep alerts once per NEW problem, not every run', async () => {
  process.env.ALERT_WEBHOOK_URL = 'https://push.example'
  const sent = []
  outbound._setFetch(async (url, opts) => { sent.push(JSON.parse(opts.body)); return { ok: true } })
  persistedStore.set('d1', { ...base, deviceId: 'd1', uuid: 'u1', state: 'running', lastBackupError: 'boom' })
  const first = await sweeps.healthSweep()
  assert.ok(first.alerted >= 1)
  assert.ok(sent.some(m => /backups-failing/.test(m.title)))
  const n = sent.length
  assert.equal((await sweeps.healthSweep()).alerted, 0)
  assert.equal(sent.length, n)
})
