'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Readable } = require('node:stream')

// Byte stream like a child process's stdout (not an object-mode stream).
function bytes (text) {
  const r = new Readable({ read () {} })
  r.push(Buffer.from(text))
  r.push(null)
  return r
}

process.env.R2_BUCKET = 'test-bucket'
const store = require('../lib/snapshot-store')

// Minimal in-memory S3: just the commands snapshot-store sends.
function fakeS3 () {
  const objects = new Map() // key -> { body: Buffer, lastModified }
  const client = {
    objects,
    config: { requestChecksumCalculation: 'WHEN_REQUIRED' },
    async send (cmd) {
      const name = cmd.constructor.name
      const i = cmd.input
      if (name === 'PutObjectCommand') {
        // lib-storage hands over a Buffer (single part) or a stream.
        let body
        if (Buffer.isBuffer(i.Body) || i.Body instanceof Uint8Array) body = Buffer.from(i.Body)
        else if (typeof i.Body === 'string') body = Buffer.from(i.Body)
        else {
          const chunks = []
          for await (const c of i.Body) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from([c]))
          body = Buffer.concat(chunks)
        }
        objects.set(i.Key, { body, lastModified: new Date() })
        return {}
      }
      if (name === 'HeadObjectCommand') {
        const o = objects.get(i.Key)
        if (!o) { const e = new Error('nf'); e.name = 'NotFound'; throw e }
        return { ContentLength: o.body.length, LastModified: o.lastModified }
      }
      if (name === 'ListObjectsV2Command') {
        const Contents = [...objects.entries()].filter(([k]) => k.startsWith(i.Prefix)).map(([k, o]) => ({ Key: k, Size: o.body.length }))
        return { Contents, IsTruncated: false }
      }
      if (name === 'GetObjectCommand') {
        const o = objects.get(i.Key)
        if (!o) { const e = new Error('nk'); e.name = 'NoSuchKey'; throw e }
        return { Body: Readable.from([o.body]), ContentLength: o.body.length }
      }
      if (name === 'DeleteObjectCommand') { objects.delete(i.Key); return {} }
      throw new Error(`unexpected command ${name}`)
    }
  }
  return client
}

const UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
let s3
// Stand-in for lib-storage's Upload: drain the stream into the fake store.
async function fakeUpload (client, params) {
  const chunks = []
  for await (const c of params.Body) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from([c]))
  client.objects.set(params.Key, { body: Buffer.concat(chunks), lastModified: new Date() })
}
test.beforeEach(() => { s3 = fakeS3(); store._setClientFactory(() => s3, fakeUpload) })
test.after(() => store._setClientFactory(null))

test('every upload is a new object and never overwrites an earlier one', async () => {
  const a = await store.uploadSnapshotStream(UUID, bytes('one'), { createdAt: 1000 })
  const b = await store.uploadSnapshotStream(UUID, bytes('two!'), { createdAt: 2000 })
  assert.notEqual(a.key, b.key)
  assert.equal(s3.objects.get(a.key).body.toString(), 'one')
  assert.equal(b.sizeBytes, 4)
})

test('listBackups is newest first and includes the legacy object last', async () => {
  await store.uploadSnapshotStream(UUID, bytes('1'), { createdAt: 1000 })
  await store.uploadSnapshotStream(UUID, bytes('2'), { createdAt: 3000 })
  s3.objects.set(store.legacyKeyFor(UUID), { body: Buffer.from('old'), lastModified: new Date(5) })
  const list = await store.listBackups(UUID)
  assert.deepEqual(list.map(b => b.createdAt), [3000, 1000, 5])
  assert.deepEqual(list.map(b => b.legacy), [false, false, true])
})

test('listBackups does not include another server\'s backups', async () => {
  await store.uploadSnapshotStream('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', bytes('x'), { createdAt: 1 })
  assert.deepEqual(await store.listBackups(UUID), [])
})

test('pruneBackups keeps the newest N, never touches the legacy object, never deletes the newest', async () => {
  for (const t of [1, 2, 3, 4]) await store.uploadSnapshotStream(UUID, bytes('d'), { createdAt: t })
  s3.objects.set(store.legacyKeyFor(UUID), { body: Buffer.from('old'), lastModified: new Date() })
  const removed = await store.pruneBackups(UUID, 2)
  assert.equal(removed.length, 2)
  const left = (await store.listBackups(UUID)).filter(b => !b.legacy).map(b => b.createdAt)
  assert.deepEqual(left, [4, 3])
  assert.ok(s3.objects.has(store.legacyKeyFor(UUID)))
  await store.pruneBackups(UUID, 0) // clamped to 1
  assert.deepEqual((await store.listBackups(UUID)).filter(b => !b.legacy).map(b => b.createdAt), [4])
})

test('downloadBackupToFile writes the object and rejects a missing one', async () => {
  const up = await store.uploadSnapshotStream(UUID, bytes('payload'), { createdAt: 9 })
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dl-')), 'f.tar')
  await store.downloadBackupToFile(up.key, dest)
  assert.equal(fs.readFileSync(dest, 'utf8'), 'payload')
  await assert.rejects(() => store.downloadBackupToFile('lab-backups/none/1.tar', dest))
})

test('deleteSnapshot removes versioned and legacy objects', async () => {
  await store.uploadSnapshotStream(UUID, bytes('1'), { createdAt: 1 })
  s3.objects.set(store.legacyKeyFor(UUID), { body: Buffer.from('old'), lastModified: new Date() })
  await store.deleteSnapshot(UUID)
  assert.equal(s3.objects.size, 0)
})
