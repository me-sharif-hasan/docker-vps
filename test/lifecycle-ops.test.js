'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')

const podmanClient = require('../lib/podman-client')
const snapshotStore = require('../lib/snapshot-store')
const firewallPorts = require('../lib/firewall-ports')
const diskQuota = require('../lib/disk-quota')
const store = require('../lib/persisted-lab-store')

let containerStateResult = 'running'
let exportExitCode = 0
let listResult = []
let downloadFail = new Set()
let importFail = false
const created = []
const podmanCalls = []

podmanClient.containerState = async () => containerStateResult
podmanClient.exportContainerStream = () => {
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
  setImmediate(() => child.emit('close', exportExitCode))
  return child
}
let podmanHook = null
podmanClient.podman = async (args) => { podmanCalls.push(args.join(' ')); if (podmanHook) podmanHook(args); return { stdout: '' } }
podmanClient.importImage = async () => { if (importFail) throw new Error('bad archive') }
podmanClient.createContainer = async (...args) => { created.push(args); return 'new-container' }
podmanClient.waitForSshReady = async () => {}
podmanClient.generateSshKeyPair = async () => ({ privateKey: 'k', publicKey: 'p' })

let uploadN = 0
snapshotStore.uploadSnapshotStream = async (uuid) => ({ key: `lab-backups/${uuid}/${++uploadN}.tar`, sizeBytes: 50 })
snapshotStore.deleteObject = async () => {}
snapshotStore.pruneBackups = async () => []
snapshotStore.listBackups = async () => listResult
snapshotStore.downloadBackupToFile = async (key) => { if (downloadFail.has(key)) throw new Error('truncated'); return true }
firewallPorts.closeFirewallPort = async () => {}
firewallPorts.openFirewallPort = async () => {}
diskQuota.assignDiskQuota = async () => {}

const lifecycle = require('../lib/persisted-lab-lifecycle')
const { settings } = require('../settings')
const verifiedEntitlements = require('../lib/verified-entitlement-store')
settings.persistedLabsEnabled = true

const DEVICE = '__ops_device__'
const UUID = '__ops_uuid__'
const B = (key, createdAt) => ({ key, sizeBytes: 5, createdAt, legacy: false })

function seed (extra = {}) {
  store.set(DEVICE, { deviceId: DEVICE, uuid: UUID, containerId: 'c1', sshPort: 39997, projectId: 60020, publicKey: 'p', privateKey: 'k', state: 'running', createdAt: 1, lastSeenAt: 1, reclaimGraceStartedAt: null, snapshotKey: null, ...extra })
}

test.afterEach(() => {
  store.remove(DEVICE)
  containerStateResult = 'running'; exportExitCode = 0; listResult = []; downloadFail = new Set(); importFail = false
  created.length = 0; podmanCalls.length = 0; podmanHook = null
  settings.maintenanceMode = false; settings.salesPaused = false; settings.maxServers = null; settings.applyPlanLimits = false
  settings.subscriberDeviceIds = settings.subscriberDeviceIds.filter(id => id !== DEVICE)
  verifiedEntitlements.remove(DEVICE)
})

// ── suspend ──────────────────────────────────────────────────────────
test('suspend snapshots, stops and freezes a running server; nothing is deleted', async () => {
  seed()
  const r = await lifecycle.suspendServer(UUID, 'admin1')
  assert.equal(r.state, 'suspended')
  assert.equal(r.suspendedBy, 'admin1')
  assert.ok(podmanCalls.some(c => c.startsWith('stop')))
  assert.ok(!podmanCalls.some(c => c.startsWith('rm')))
})

test('suspend of a server whose snapshot fails leaves it running and unsuspended', async () => {
  seed()
  exportExitCode = 1
  await assert.rejects(() => lifecycle.suspendServer(UUID, 'a'), /export exited 1/)
  assert.equal(store.findByUuid(UUID).state, 'running')
})

test('a suspended server is not reclaimed, not boot-resumed, not provisioned and not admin-resumed', async () => {
  seed({ state: 'suspended', reclaimGraceStartedAt: Date.now() - 400 * 86400000 })
  await lifecycle.reclaimSweep()
  assert.ok(store.findByUuid(UUID), 'record survives reclaim')
  await lifecycle.resumeAllOnBoot()
  assert.equal(store.findByUuid(UUID).state, 'suspended')
  await assert.rejects(() => lifecycle.adminResumeLab(UUID), /suspended/)
  const { provisionPersistedLab } = require('../lib/persisted-lab-lifecycle')
  await assert.rejects(() => provisionPersistedLab(DEVICE, UUID, '1.1.1.1'), /suspended/)
})

test('unsuspend returns it to stopped; unsuspending a normal server is an error', () => {
  seed({ state: 'suspended' })
  assert.equal(lifecycle.unsuspendServer(UUID).state, 'stopped')
  assert.throws(() => lifecycle.unsuspendServer(UUID), /not suspended/)
  assert.throws(() => lifecycle.unsuspendServer('nope'), /not found/)
})

// ── backup now ───────────────────────────────────────────────────────
test('backupNow records the backup; refuses a stopped server; a failure is reported and recorded', async () => {
  seed()
  const r = await lifecycle.backupNow(UUID)
  assert.match(r.key, /lab-backups/)
  assert.equal(store.findByUuid(UUID).lastBackupKey, r.key)
  store.set(DEVICE, { ...store.get(DEVICE), state: 'stopped' })
  await assert.rejects(() => lifecycle.backupNow(UUID), /Start the server/)
  store.set(DEVICE, { ...store.get(DEVICE), state: 'running' })
  exportExitCode = 3
  await assert.rejects(() => lifecycle.backupNow(UUID), /exited 3/)
})

test('two operations on one server cannot overlap', async () => {
  seed()
  let release
  const gate = new Promise(r => { release = r })
  const first = lifecycle.withServerLock(UUID, () => gate)
  await assert.rejects(() => lifecycle.backupNow(UUID), /already running/)
  release(); await first
})

// ── restore a chosen backup ──────────────────────────────────────────
test('restoreBackup: safety backup first, then the container is replaced from the chosen backup', async () => {
  seed()
  listResult = [B('new', 3), B('chosen', 2)]
  const r = await lifecycle.restoreBackup(UUID, 'chosen')
  assert.equal(r.restored, true)
  assert.ok(r.safetyBackupKey)
  const order = podmanCalls.filter(c => c.startsWith('stop') || c.startsWith('rm -f c1'))
  assert.equal(order.length, 2)
  assert.equal(created.length, 1)
})

test('restoreBackup: if the safety backup fails nothing is touched', async () => {
  seed()
  listResult = [B('chosen', 2)]
  exportExitCode = 1
  await assert.rejects(() => lifecycle.restoreBackup(UUID, 'chosen'), /safety backup/)
  assert.deepEqual(podmanCalls.filter(c => c.startsWith('rm')), [])
  assert.equal(created.length, 0)
})

test('restoreBackup: unknown key is refused before anything happens', async () => {
  seed()
  listResult = [B('a', 1)]
  await assert.rejects(() => lifecycle.restoreBackup(UUID, 'not-mine'), /Backup not found/)
  assert.deepEqual(podmanCalls, [])
})

test('restoreBackup: a bad chosen backup rolls back to the newest one, and says so', async () => {
  seed()
  listResult = [B('newest', 3), B('chosen', 2)]
  downloadFail = new Set(['chosen'])
  await assert.rejects(() => lifecycle.restoreBackup(UUID, 'chosen'), /put back as it was/)
  assert.equal(store.findByUuid(UUID).state, 'running')
  assert.equal(created.length, 1) // the rollback container
})

test('restoreBackup: when rollback also fails the record is kept (stopped) and the message says contact support', async () => {
  seed()
  listResult = [B('chosen', 2)]
  downloadFail = new Set(['chosen'])
  await assert.rejects(() => lifecycle.restoreBackup(UUID, 'chosen'), /rollback failed too/)
  assert.ok(store.findByUuid(UUID))
  assert.equal(store.findByUuid(UUID).state, 'stopped')
})

test('restoreBackup: refused for suspended servers', async () => {
  seed({ state: 'suspended' })
  await assert.rejects(() => lifecycle.restoreBackup(UUID, 'x'), /cannot be restored/)
})

// ── verify ───────────────────────────────────────────────────────────
test('verifyBackup records ok / empty / failed / no-backup results', async () => {
  listResult = [B('k1', 1)]
  assert.equal((await lifecycle.verifyBackup(UUID, { counter: async () => 42 })).ok, true)
  assert.equal((await lifecycle.verifyBackup(UUID, { counter: async () => 0 })).ok, false)
  assert.match((await lifecycle.verifyBackup(UUID, { counter: async () => { throw new Error('tar exited 2') } })).error, /tar exited 2/)
  downloadFail = new Set(['k1'])
  assert.match((await lifecycle.verifyBackup(UUID, { counter: async () => 1 })).error, /truncated/)
  listResult = []
  assert.match((await lifecycle.verifyBackup(UUID)).error, /No backup exists/)
  assert.equal(lifecycle.getBackupCheck(UUID).ok, false)
})

test('verifySweep does nothing unless switched on', async () => {
  assert.match((await lifecycle.verifySweep()).skipped, /switched off/)
})

// ── gates ────────────────────────────────────────────────────────────
test('maintenance / sales paused / max servers stop NEW paid servers with a 503-mapped message', async () => {
  settings.subscriberDeviceIds.push(DEVICE)
  const { provisionPersistedLab } = require('../lib/persisted-lab-lifecycle')
  settings.maintenanceMode = true
  await assert.rejects(() => provisionPersistedLab(DEVICE, UUID, 'ip'), /Maximum concurrent/)
  settings.maintenanceMode = false; settings.salesPaused = true
  await assert.rejects(() => provisionPersistedLab(DEVICE, UUID, 'ip'), /Maximum concurrent.*paused/)
  settings.salesPaused = false; settings.maxServers = 1
  seed({ deviceId: '__someone_else__', uuid: '__other__' })
  store.set('__someone_else__', { ...store.get(DEVICE), deviceId: '__someone_else__', uuid: '__other__' })
  store.remove(DEVICE)
  await assert.rejects(() => provisionPersistedLab(DEVICE, UUID, 'ip'), /all server slots/)
  store.remove('__someone_else__')
})

test('maintenance does NOT stop an existing server from being resumed', async () => {
  seed()
  settings.maintenanceMode = true
  containerStateResult = 'running'
  const { provisionPersistedLab } = require('../lib/persisted-lab-lifecycle')
  const r = await provisionPersistedLab(DEVICE, UUID, 'ip')
  assert.equal(r.uuid, UUID)
})

// ── plan limits ──────────────────────────────────────────────────────
test('limitsFor is undefined (built-in limits) unless applyPlanLimits is on; then follows the plan', () => {
  settings.subscriberDeviceIds.push(DEVICE)
  assert.equal(lifecycle.limitsFor(DEVICE), undefined)
  settings.applyPlanLimits = true
  const l = lifecycle.limitsFor(DEVICE)
  assert.equal(l.memoryBytes, 1024 * 1024 * 1024)
  assert.equal(l.diskLimit, '10g')
  assert.equal(l.cpus, 0.5)
})

test('a fresh server gets plan limits only when switched on', async () => {
  settings.subscriberDeviceIds.push(DEVICE)
  const { provisionPersistedLab } = require('../lib/persisted-lab-lifecycle')
  await provisionPersistedLab(DEVICE, UUID, 'ip')
  assert.equal(created[0][4], undefined)
  store.remove(DEVICE)
  settings.applyPlanLimits = true
  await provisionPersistedLab(DEVICE, UUID, 'ip')
  assert.equal(created[1][4].memoryBytes, 1024 * 1024 * 1024)
})

// ── start hooks ──────────────────────────────────────────────────────
test('start hooks run after fresh start and after resume; a throwing hook does not break the start', async () => {
  const seen = []
  lifecycle.onServerStarted(async (rec) => { seen.push(rec.uuid) })
  lifecycle.onServerStarted(async () => { throw new Error('hook boom') })
  settings.subscriberDeviceIds.push(DEVICE)
  const { provisionPersistedLab } = require('../lib/persisted-lab-lifecycle')
  await provisionPersistedLab(DEVICE, UUID, 'ip')
  assert.deepEqual(seen, [UUID])
  containerStateResult = 'stopped'
  await provisionPersistedLab(DEVICE, UUID, 'ip')
  assert.deepEqual(seen, [UUID, UUID])
})

// ── emergency power actions ─────────────────────────────────────────────
test('force stop never exports a snapshot, escalates to kill, and marks the server stopped', async () => {
  seed()
  const exportsBefore = uploadN
  podmanHook = (args) => { if (args[0] === 'stop') throw new Error('hung') }
  const r = await lifecycle.forceStopServer(UUID)
  assert.equal(r.state, 'stopped')
  assert.equal(uploadN, exportsBefore)
  assert.deepEqual(podmanCalls, ['stop -t 10 c1', 'kill c1'])
})

test('force restart restarts a running server; a wedged one is killed and started again', async () => {
  seed()
  const ok = await lifecycle.forceRestartServer(UUID)
  assert.equal(ok.state, 'running')
  assert.deepEqual(podmanCalls, ['restart -t 10 c1'])

  podmanCalls.length = 0
  podmanHook = (args) => { if (args[0] === 'restart') throw new Error('hung'); if (args[0] === 'kill') containerStateResult = 'stopped' }
  const again = await lifecycle.forceRestartServer(UUID)
  assert.equal(again.state, 'running')
  assert.deepEqual(podmanCalls, ['restart -t 10 c1', 'kill c1', `start lab-${UUID}`])
})

test('force restart brings a stopped server up, and a suspended one is refused', async () => {
  seed()
  containerStateResult = 'stopped'
  const r = await lifecycle.forceRestartServer(UUID)
  assert.equal(r.state, 'running')
  seed({ state: 'suspended' })
  await assert.rejects(lifecycle.forceRestartServer(UUID), /suspended/)
  await assert.rejects(lifecycle.forceStopServer(UUID), /suspended/)
})
