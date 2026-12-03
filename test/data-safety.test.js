'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')

// Same mocking approach as persisted-lab-lifecycle.test.js: patch exports
// before the module under test is required.
const podmanClient = require('../lib/podman-client')
const snapshotStore = require('../lib/snapshot-store')
const firewallPorts = require('../lib/firewall-ports')
const diskQuota = require('../lib/disk-quota')
const store = require('../lib/persisted-lab-store')

let containerStateResult = 'running'
let exportExitCode = 0
let uploadSizeBytes = 100
let listResult = []
let listError = null
let downloadFailKeys = new Set()
const deletedObjects = []
const prunes = []
const uploads = []

podmanClient.containerState = async () => containerStateResult
podmanClient.exportContainerStream = () => {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  setImmediate(() => child.emit('close', exportExitCode))
  return child
}
podmanClient.podman = async () => ({ stdout: '' })
podmanClient.importImage = async (tar, tag) => { if (tar.includes('BAD')) throw new Error('bad tar') }
podmanClient.createContainer = async () => 'restored-id'
podmanClient.waitForSshReady = async () => {}
podmanClient.generateSshKeyPair = async () => ({ privateKey: 'k', publicKey: 'p' })

snapshotStore.uploadSnapshotStream = async (uuid) => {
  const r = { key: `lab-backups/${uuid}/${uploads.length + 1}.tar`, sizeBytes: uploadSizeBytes }
  uploads.push(r.key)
  return r
}
snapshotStore.deleteObject = async (key) => { deletedObjects.push(key) }
snapshotStore.pruneBackups = async (uuid, keep) => { prunes.push(keep); return [] }
snapshotStore.deleteSnapshot = async () => {}
snapshotStore.listBackups = async () => { if (listError) throw listError; return listResult }
snapshotStore.downloadBackupToFile = async (key) => { if (downloadFailKeys.has(key)) throw new Error('truncated'); return true }

firewallPorts.closeFirewallPort = async () => {}
firewallPorts.openFirewallPort = async () => {}
diskQuota.assignDiskQuota = async () => {}

const lifecycle = require('../lib/persisted-lab-lifecycle')
const { settings } = require('../settings')
const { usedProjectIds } = require('../lib/disk-quota')
settings.persistedLabsEnabled = true

const DEVICE = '__ds_device__'
const UUID = '__ds_uuid__'

function seed (extra = {}) {
  store.set(DEVICE, {
    deviceId: DEVICE, uuid: UUID, containerId: 'c1', sshPort: 39998, projectId: 60010,
    publicKey: 'p', privateKey: 'k', state: 'running', createdAt: Date.now(), lastSeenAt: Date.now(),
    reclaimGraceStartedAt: null, snapshotKey: null, ...extra
  })
}

test.afterEach(() => {
  store.remove(DEVICE)
  containerStateResult = 'running'; exportExitCode = 0; uploadSizeBytes = 100
  listResult = []; listError = null; downloadFailKeys = new Set()
  deletedObjects.length = 0; prunes.length = 0; uploads.length = 0
  settings.persistedLabsEnabled = true
  settings.subscriberDeviceIds = settings.subscriberDeviceIds.filter(id => id !== DEVICE)
  usedProjectIds.clear()
})

// ── F1 ───────────────────────────────────────────────────────────────
test('F1: a failed export deletes only the NEW object and never touches older backups', async () => {
  seed()
  exportExitCode = 1
  await assert.rejects(() => lifecycle.stopPersistedLab(UUID), /podman export exited 1/)
  assert.deepEqual(deletedObjects, [uploads[0]])
  assert.equal(prunes.length, 0) // no pruning after a failed backup
  assert.equal(store.findByUuid(UUID).state, 'running')
})

test('F1: a good export prunes to the configured retention', async () => {
  seed()
  settings.backupRetention = 5
  await lifecycle.stopPersistedLab(UUID)
  assert.deepEqual(prunes, [5])
  assert.equal(deletedObjects.length, 0)
  settings.backupRetention = 3
})

// ── F2 ───────────────────────────────────────────────────────────────
test('F2: a storage error while listing backups is NOT treated as "no backup"', async () => {
  seed()
  containerStateResult = 'missing'
  listError = new Error('R2 unreachable')
  await assert.rejects(() => lifecycle.adminResumeLab(UUID), /R2 unreachable/)
  // The record must still be there, untouched.
  assert.equal(store.findByUuid(UUID).uuid, UUID)
})

test('F2: restore falls back to an older backup when the newest is corrupt', async () => {
  seed()
  containerStateResult = 'missing'
  listResult = [
    { key: 'newest', sizeBytes: 1, createdAt: 3, legacy: false },
    { key: 'older', sizeBytes: 1, createdAt: 2, legacy: false }
  ]
  downloadFailKeys = new Set(['newest'])
  const rec = await lifecycle.adminResumeLab(UUID)
  assert.equal(rec.state, 'running')
  assert.equal(rec.containerId, 'restored-id')
})

test('F2: when every backup fails, restore throws instead of creating an empty server', async () => {
  seed()
  containerStateResult = 'missing'
  listResult = [{ key: 'only', sizeBytes: 1, createdAt: 1, legacy: false }]
  downloadFailKeys = new Set(['only'])
  await assert.rejects(() => lifecycle.adminResumeLab(UUID), /None of 1 backup\(s\) could be restored/)
})

test('F2: restore releases the previous quota project id', async () => {
  seed({ projectId: 60010 })
  usedProjectIds.add(60010)
  containerStateResult = 'missing'
  listResult = [{ key: 'k', sizeBytes: 1, createdAt: 1, legacy: false }]
  const rec = await lifecycle.adminResumeLab(UUID)
  assert.notEqual(rec.projectId, 60010)
  assert.equal(usedProjectIds.has(60010), false)
})

// ── F3 ───────────────────────────────────────────────────────────────
test('F3: switching persistedLabsEnabled off does not stop or reclaim saved servers', async () => {
  seed()
  settings.persistedLabsEnabled = false
  const result = await lifecycle.reclaimSweep()
  assert.match(result.skipped, /switched off/)
  const rec = store.findByUuid(UUID)
  assert.equal(rec.state, 'running')
  assert.equal(uploads.length, 0)
})

test('F3: a lapsed server in grace is not deleted while the switch is off', async () => {
  seed({ state: 'reclaim_grace', reclaimGraceStartedAt: Date.now() - 400 * 24 * 3600 * 1000 })
  settings.persistedLabsEnabled = false
  await lifecycle.reclaimSweep()
  assert.ok(store.findByUuid(UUID), 'record must survive')
})

// ── F4 ───────────────────────────────────────────────────────────────
test('F4: backupSweep backs up a running server that has never been backed up', async () => {
  seed()
  const r = await lifecycle.backupSweep()
  assert.equal(r.ok, 1)
  const rec = store.findByUuid(UUID)
  assert.equal(rec.lastBackupKey, uploads[0])
  assert.ok(rec.lastBackupAt)
  assert.equal(rec.lastBackupError, null)
})

test('F4: backupSweep skips a server backed up within the interval', async () => {
  seed({ lastBackupAt: Date.now() - 1000 })
  const r = await lifecycle.backupSweep()
  assert.equal(r.ok, 0)
  assert.equal(uploads.length, 0)
})

test('F4: backupSweep backs up again once the interval has passed', async () => {
  seed({ lastBackupAt: Date.now() - 25 * 3600 * 1000 })
  const r = await lifecycle.backupSweep()
  assert.equal(r.ok, 1)
})

test('F4: a failed scheduled backup is recorded, and the server keeps running', async () => {
  seed()
  exportExitCode = 2
  const r = await lifecycle.backupSweep()
  assert.equal(r.failed, 1)
  const rec = store.findByUuid(UUID)
  assert.match(rec.lastBackupError, /exited 2/)
  assert.equal(rec.state, 'running')
})

test('F4: backupSweep does nothing while persisted labs are switched off', async () => {
  seed()
  settings.persistedLabsEnabled = false
  const r = await lifecycle.backupSweep()
  assert.match(r.skipped, /switched off/)
  assert.equal(uploads.length, 0)
})

// ── F6 ───────────────────────────────────────────────────────────────
test('F6: reserveFromStore re-marks every stored project id as used after a restart', () => {
  seed({ projectId: 60123 })
  usedProjectIds.clear()
  lifecycle.reserveFromStore()
  assert.ok(usedProjectIds.has(60123))
})
