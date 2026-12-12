'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

process.env.LABS_DATA_KEY ||= Buffer.alloc(32, 7).toString('base64')
process.env.R2_BUCKET = 'bucket'

const snapshotStore = require('../lib/snapshot-store')
const nightly = require('../lib/dr/nightly')
const { readArchive } = require('../lib/dr/archive')
const { Readable } = require('stream')

const objects = new Map()
snapshotStore._setClientFactory(() => ({
  send: async (cmd) => {
    const { Key, Prefix } = cmd.input
    if (cmd.constructor.name === 'HeadObjectCommand') return { ContentLength: objects.get(Key)?.length }
    if (cmd.constructor.name === 'ListObjectsV2Command') return { Contents: [...objects.keys()].filter(k => k.startsWith(Prefix)).map(k => ({ Key: k })) }
    objects.delete(Key)
    return {}
  }
}), async (_client, { Key, Body }) => {
  const chunks = []
  for await (const chunk of Body) chunks.push(chunk)
  objects.set(Key, Buffer.concat(chunks))
})

test('the nightly copy runs once a day, opens with the passphrase and keeps the newest 14', async () => {
  const phrase = 'a long test passphrase'
  nightly.turnOn(phrase)
  const day = 24 * 60 * 60 * 1000
  const start = Date.UTC(2026, 0, 1)
  for (let i = 0; i < 16; i++) await nightly.tick(start + i * day)
  await nightly.tick(start + 15 * day + 1000)
  assert.equal(objects.size, nightly.KEEP)
  assert.equal(nightly.status().lastError, null)
  const newest = [...objects.keys()].sort().at(-1)
  assert.ok(newest.split('/')[1].startsWith('serverkit-platform-'))
  const opened = await readArchive(phrase, Readable.from([objects.get(newest)]))
  assert.equal(opened.meta.kind, 'platform')
  assert.ok(!objects.get(newest).includes(Buffer.from(phrase)))
  nightly.turnOff()
  assert.equal(nightly.status().on, false)
})
