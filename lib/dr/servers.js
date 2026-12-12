'use strict'

// One server's disk, out to the operator's computer and back again, without a
// copy ever being written on this machine.

const { PassThrough } = require('stream')

const store = require('../persisted-lab-store')
const snapshotLog = require('../snapshot-log')
const snapshotStore = require('../snapshot-store')
const verifiedEntitlements = require('../verified-entitlement-store')
const accounts = require('../platform/accounts')
const instanceNames = require('../platform/instance-names')
const hostExec = require('../hosts/exec')
const placement = require('../hosts/placement')
const podmanClient = require('../podman-client')
const lifecycle = require('../persisted-lab-lifecycle')

const stamp = (now = new Date()) => now.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')

function hostOrNull (record) {
  try { return placement.hostForRecord(record) } catch { return null }
}

async function containerStateOf (record) {
  const host = hostOrNull(record)
  if (!host) return 'missing'
  return hostExec.runOn(host, () => podmanClient.containerState(`lab-${record.uuid}`))
}

// A backup is the same disk export, so the last good one says roughly how big
// this download will be.
function list () {
  const sizes = new Map()
  for (const e of snapshotLog.getRecent(Infinity)) if (e.status === 'success' && e.sizeBytes && !sizes.has(e.uuid)) sizes.set(e.uuid, e.sizeBytes)
  return store.all().filter(r => r.state !== 'deleted').map(r => ({
    estimatedBytes: sizes.get(r.uuid) || null,
    uuid: r.uuid,
    name: instanceNames.nameFor(r.uuid),
    email: accounts.findByDevice(r.deviceId)?.email || null,
    state: r.state,
    awaitingImport: !!r.awaitingImport,
    disk: r.limits?.disk || null
  }))
}

// `podman export`, ending only if it really succeeded: a failed export must
// not look like a complete backup.
function exportStream (record, host) {
  const child = hostExec.runOn(host, () => podmanClient.exportContainerStream(record.containerId))
  const out = new PassThrough()
  let stderr = ''
  let bytes = 0
  child.stderr.on('data', d => { stderr = (stderr + d).slice(-500) })
  child.stdout.on('data', d => { bytes += d.length })
  child.stdout.pipe(out, { end: false })
  child.on('error', err => out.destroy(err))
  child.on('close', code => {
    if (code === 0 && bytes) out.end()
    else out.destroy(new Error(`The disk could not be read: ${stderr.trim() || `exit ${code}`}`))
  })
  out.on('close', () => { if (child.exitCode === null) child.kill('SIGKILL') })
  return out
}

// What to stream for one server: its live disk, or its newest cloud backup if
// the container is gone.
async function openExport (uuid) {
  const record = store.findByUuid(uuid)
  if (!record || record.state === 'deleted') throw new Error('Server not found')
  const account = accounts.findByDevice(record.deviceId)
  const name = instanceNames.nameFor(uuid)

  let source
  let from = 'disk'
  if (await containerStateOf(record) === 'missing') {
    const [newest] = await snapshotStore.listBackups(uuid)
    if (!newest) throw new Error('This server has no disk here and no cloud backup')
    source = await snapshotStore.openBackupStream(newest.key)
    from = 'cloud backup'
  } else {
    source = exportStream(record, hostOrNull(record))
  }

  const { awaitingImport, ...saved } = record
  const meta = {
    kind: 'server',
    exportedAt: Date.now(),
    from,
    record: saved,
    name,
    plan: verifiedEntitlements.get(record.deviceId),
    account
  }
  return { meta, source, filename: `serverkit-server-${name || 'server'}-${uuid.slice(0, 8)}-${stamp()}.skdr` }
}

// Puts back what this system does not already know. Nothing it has is changed.
function adopt (meta) {
  const known = store.findByUuid(meta.record.uuid)
  if (known) return known
  const { deviceId, uuid } = meta.record
  if (store.get(deviceId)) throw new Error('This user already has a different server here')
  store.set(deviceId, { ...meta.record, awaitingImport: true })
  if (meta.name && !instanceNames.nameFor(uuid)) {
    try { instanceNames.rename(uuid, meta.name) } catch { /* taken: the server still works by its ID */ }
  }
  if (meta.plan && !verifiedEntitlements.get(deviceId)) verifiedEntitlements.set(deviceId, meta.plan)
  if (meta.account && !accounts.findByDevice(deviceId) && !accounts.getById(meta.account.accountId)) accounts.save(meta.account)
  return store.get(deviceId)
}

async function restore (meta, payload, { replace = false } = {}) {
  if (meta.kind !== 'server' || !meta.record?.uuid) throw new Error('This is not a server backup')
  const record = adopt(meta)

  return lifecycle.withServerLock(record.uuid, async () => {
    // A new machine does not know the old one's machine ids.
    let host = hostOrNull(record)
    if (!host) {
      const need = record.limits ? { cpuCores: record.limits.cpuCores, memoryMb: record.limits.memoryMb } : null
      host = placement.pickHost(Date.now(), { need })
      record.hostId = host.hostId
    }

    return hostExec.runOn(host, async () => {
      const exists = await podmanClient.containerState(`lab-${record.uuid}`) !== 'missing'
      if (exists && !replace && !record.awaitingImport) {
        throw new Error('This server is already running here. Tick "replace" to overwrite its disk.')
      }

      const image = `serverkit-lab-restore:${record.uuid}`
      try {
        // Resolves only once the whole file has been read and checked.
        await podmanClient.importImageStream(payload, image)
      } catch (err) {
        await hostExec.podman(['rmi', image]).catch(() => {})
        throw err
      }

      if (exists) await podmanClient.removeContainer(`lab-${record.uuid}`)
      const wanted = record.state
      delete record.awaitingImport
      try {
        await lifecycle.buildFromImage(record, image)
      } catch (err) {
        record.awaitingImport = true
        store.set(record.deviceId, record)
        throw err
      }
      // Stopped, suspended and lapsed servers stay that way.
      if (wanted !== 'running') {
        await hostExec.podman(['stop', `lab-${record.uuid}`]).catch(() => {})
        record.state = wanted
        store.set(record.deviceId, record)
      }
      return { uuid: record.uuid, name: instanceNames.nameFor(record.uuid), state: record.state }
    })
  })
}

// For a server whose file is not coming: stop waiting, so the usual cloud
// restore can run again.
function release (uuid) {
  const record = store.findByUuid(uuid)
  if (!record) throw new Error('Server not found')
  delete record.awaitingImport
  store.set(record.deviceId, record)
}

module.exports = { list, openExport, restore, release, containerStateOf }
