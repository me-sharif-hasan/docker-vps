'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { Readable, Writable } = require('stream')
const crypto = require('crypto')
const Fastify = require('fastify')

const { writeArchive, readArchive } = require('../lib/dr/archive')
const platform = require('../lib/dr/platform')
const store = require('../lib/persisted-lab-store')
const lifecycle = require('../lib/persisted-lab-lifecycle')
const { freeze } = require('../lib/json-store')

const PASS = 'a long passphrase'

async function pack (meta, payload, passphrase = PASS) {
  const chunks = []
  const sink = new Writable({ write (c, _e, done) { chunks.push(c); done() } })
  await writeArchive(passphrase, meta, Readable.from([payload]), sink)
  return Buffer.concat(chunks)
}

async function unpack (file, passphrase = PASS) {
  const { meta, payload } = await readArchive(passphrase, Readable.from([file]))
  const chunks = []
  for await (const c of payload) chunks.push(c)
  return { meta, data: Buffer.concat(chunks) }
}

test('a backup file opens with its passphrase only, and only when whole', async () => {
  const disk = crypto.randomBytes(3 * 1024 * 1024 + 7)
  const file = await pack({ kind: 'server', note: 'x' }, disk)

  const out = await unpack(file)
  assert.equal(out.meta.note, 'x')
  assert.ok(out.data.equals(disk))
  assert.ok(!file.includes(Buffer.from('"kind"')))

  await assert.rejects(unpack(file, 'the wrong passphrase'), /Wrong passphrase/)
  await assert.rejects(unpack(file.subarray(0, file.length - 100)), /incomplete/)
  const damaged = Buffer.from(file); damaged[damaged.length - 5] ^= 1
  await assert.rejects(unpack(damaged), /damaged/)
  await assert.rejects(pack({}, disk, 'short'), /at least 10/)
})

test('the platform backup carries the records, and a restore locks servers with no disk here', async () => {
  store.set('dr-1', { deviceId: 'dr-1', uuid: 'cccccccc-0000-4000-8000-000000000001', state: 'running', sshPort: 32001, privateKey: 'k' })
  const files = platform.collect()
  assert.ok(files['root/persisted-labs.json'])

  store.remove('dr-1')
  platform.apply(files, { hasDisk: () => false })
  const saved = JSON.parse(fs.readFileSync(store.STORE_FILE, 'utf8'))
  assert.equal(saved['dr-1'].awaitingImport, true)

  assert.throws(() => platform.apply({ 'data/../evil': 'eA==' }), /unexpected entry/)
  assert.throws(() => platform.apply({ 'root/server.js': 'eA==' }), /unexpected entry/)
})

test('the new machine keeps its own settings, except the keys stored data needs', () => {
  const merged = platform.mergeEnv('PORT=9000\nLABS_DATA_KEY=new\n', 'PORT=1\nHOST_IP=1.2.3.4\nLABS_DATA_KEY=old\nR2_BUCKET=b\n')
  assert.match(merged, /PORT=9000/)
  assert.match(merged, /LABS_DATA_KEY=old/)
  assert.match(merged, /R2_BUCKET=b/)
  assert.doesNotMatch(merged, /LABS_DATA_KEY=new|HOST_IP|PORT=1\n/)
})

test('a server waiting for its file is not replaced by an empty one', async () => {
  store.set('dr-2', { deviceId: 'dr-2', uuid: 'cccccccc-0000-4000-8000-000000000002', state: 'running', awaitingImport: true })
  await assert.rejects(lifecycle.provisionPersistedLab('dr-2', 'x', '1.1.1.1'), /being restored/)
  store.remove('dr-2')
})

test('a restore uploaded in pieces reaches the server, and only an owner may', async () => {
  process.env.ADMIN_KEY = 'test-admin'
  const app = Fastify()
  await app.register(require('../routes/dr-routes'), { restart: () => {} })
  const headers = { 'x-admin-key': 'test-admin' }

  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/dr/servers' })).statusCode, 401)

  const file = await pack({ kind: 'platform' }, Buffer.from(JSON.stringify({ files: platform.collect() })))
  const { sessionId } = (await app.inject({ method: 'POST', url: '/api/admin/dr/restore', headers, payload: { passphrase: PASS, replace: true } })).json().data
  const half = Math.floor(file.length / 2)
  for (const [seq, piece] of [file.subarray(0, half), file.subarray(half)].entries()) {
    const r = await app.inject({ method: 'PUT', url: `/api/admin/dr/restore/${sessionId}/chunk?seq=${seq}`, headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: piece })
    assert.equal(r.statusCode, 200, r.body)
  }
  await app.inject({ method: 'POST', url: `/api/admin/dr/restore/${sessionId}/finish`, headers })
  let status
  for (let i = 0; i < 50 && !['done', 'failed'].includes(status?.state); i++) {
    await new Promise(r => setTimeout(r, 100))
    status = (await app.inject({ method: 'GET', url: `/api/admin/dr/restore/${sessionId}`, headers })).json().data
  }
  freeze(false)
  assert.equal(status.state, 'done', status.error)
  assert.ok(status.result.files > 0)
  delete process.env.ADMIN_KEY
  await app.close()
})

test('a server disk goes out, comes back, and is not overwritten by accident', async () => {
  const { EventEmitter } = require('events')
  const { PassThrough } = require('stream')
  const podman = require('../lib/podman-client')
  const servers = require('../lib/dr/servers')
  const disk = crypto.randomBytes(2 * 1024 * 1024)
  const uuid = 'cccccccc-0000-4000-8000-000000000003'
  store.set('dr-3', { deviceId: 'dr-3', uuid, containerId: 'c3', state: 'running', sshPort: 32003, privateKey: 'k' })

  let present = true
  let imported = null
  const real = { ...podman }
  const realBuild = lifecycle.buildFromImage
  podman.containerState = async () => present ? 'running' : 'missing'
  podman.removeContainer = async () => { present = false }
  podman.importImageStream = async (stream) => {
    const chunks = []
    for await (const c of stream) chunks.push(c)
    imported = Buffer.concat(chunks)
  }
  lifecycle.buildFromImage = async (record) => { present = true; record.state = 'running'; store.set(record.deviceId, record) }
  let exitCode = 0
  podman.exportContainerStream = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, kill () {} })
    setImmediate(() => { child.stdout.end(disk); child.stdout.on('end', () => { child.exitCode = exitCode; child.emit('close', exitCode) }) })
    return child
  }

  const save = async () => {
    const opened = await servers.openExport(uuid)
    const chunks = []
    await writeArchive(PASS, opened.meta, opened.source, new Writable({ write (c, _e, done) { chunks.push(c); done() } }))
    return Buffer.concat(chunks)
  }
  const load = async (file, options) => {
    const { meta, payload } = await readArchive(PASS, Readable.from([file]))
    return servers.restore(meta, payload, options)
  }

  try {
    const file = await save()

    await assert.rejects(load(file), /already running/)
    assert.equal(imported, null)

    // a new machine: no record, no container
    store.remove('dr-3')
    present = false
    await load(file)
    assert.ok(imported.equals(disk))
    assert.equal(store.get('dr-3').state, 'running')
    assert.equal(store.get('dr-3').awaitingImport, undefined)

    // a cut-off file never becomes a server
    present = false
    store.set('dr-3', { ...store.get('dr-3'), awaitingImport: true })
    await assert.rejects(load(file.subarray(0, file.length - 500)))
    assert.equal(present, false)
    assert.equal(store.get('dr-3').awaitingImport, true)

    // a failed export is not a backup
    delete store.get('dr-3').awaitingImport
    present = true
    exitCode = 1
    await assert.rejects(save(), /could not be read/)
  } finally {
    Object.assign(podman, real)
    lifecycle.buildFromImage = realBuild
    store.remove('dr-3')
  }
})
