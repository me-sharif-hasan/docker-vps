'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

process.env.JWT_SECRET = 'test-secret'
const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {} }

const podmanClient = require('../lib/podman-client')
const keySync = require('../lib/platform/key-sync')

const UUID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const base = { deviceId: 'dev-r', uuid: UUID, publicKey: 'OLD-PUB', privateKey: 'OLD-PRIV', state: 'running' }

function fakes ({ storeFails = false } = {}) {
  const records = new Map([[base.deviceId, { ...base }]])
  const written = []
  podmanClient.podman = async (args) => {
    const script = args[args.length - 1]
    const b64 = /echo (\S+) \| base64/.exec(script)[1]
    written.push(Buffer.from(b64, 'base64').toString('utf8'))
    return { stdout: '' }
  }
  const store = {
    findByUuid: (u) => [...records.values()].find((r) => r.uuid === u) || null,
    set: (id, r) => { if (storeFails) throw new Error('disk full'); records.set(id, r) }
  }
  const lifecycle = { withServerLock: async (u, fn) => fn() }
  const generate = async () => ({ privateKey: 'NEW-PRIV', publicKey: 'NEW-PUB' })
  return { records, written, deps: { store, lifecycle, generate } }
}

test('rotation writes the new key into the container, then saves the record', async () => {
  const f = fakes()
  const r = await keySync.rotateKey(UUID, f.deps)
  assert.ok(r.rotatedAt)
  assert.match(f.written[0], /^NEW-PUB\n/)
  const rec = f.records.get('dev-r')
  assert.equal(rec.privateKey, 'NEW-PRIV'); assert.equal(rec.publicKey, 'NEW-PUB'); assert.ok(rec.keyRotatedAt)
})

test('if the container write fails, the record keeps the OLD working key', async () => {
  const f = fakes()
  podmanClient.podman = async () => { throw new Error('exec failed') }
  await assert.rejects(keySync.rotateKey(UUID, f.deps), /exec failed/)
  assert.equal(f.records.get('dev-r').privateKey, 'OLD-PRIV')
})

test('if saving the record fails, the old key is written back into the container', async () => {
  const f = fakes({ storeFails: true })
  await assert.rejects(keySync.rotateKey(UUID, f.deps), /disk full/)
  assert.equal(f.written.length, 2)
  assert.match(f.written[0], /^NEW-PUB\n/)
  assert.match(f.written[1], /^OLD-PUB\n/) // rolled back
  assert.equal(f.records.get('dev-r').privateKey, 'OLD-PRIV')
})

test('refuses a stopped server and an unknown one, without generating or writing anything', async () => {
  const f = fakes()
  f.records.get('dev-r').state = 'stopped'
  await assert.rejects(keySync.rotateKey(UUID, f.deps), /Start the server/)
  await assert.rejects(keySync.rotateKey('00000000-0000-4000-8000-000000000000', f.deps), /not found/)
  assert.equal(f.written.length, 0)
})
