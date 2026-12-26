'use strict'

// One encrypted copy of every user database in cloud storage, replaced nightly.

const crypto = require('crypto')
const { PassThrough } = require('stream')
const store = require('./store')
const { openDump } = require('./dump')
const { writeArchive } = require('../../dr/archive')
const storage = require('../../snapshot-store')
const outbound = require('../outbound')

const EVERY_MS = 24 * 60 * 60 * 1000
const keyOf = (id) => `database-backups/${id}.skdr`

// Derived from the server's data key: without it the copies cannot be read.
function passphrase () {
  const key = process.env.LABS_DATA_KEY
  return key ? crypto.createHmac('sha256', key).update('database-backups').digest('hex') : null
}

const isOn = () => storage.isConfigured() && !!passphrase()

async function run (id, now = Date.now()) {
  const source = openDump(id)
  const sink = new PassThrough()
  // A failed dump ends the upload with an error, so the previous copy stays.
  await Promise.all([
    writeArchive(passphrase(), { kind: 'database', name: id, exportedAt: now }, source, sink),
    storage.putStream(keyOf(id), sink)
  ])
  const record = store.get(id)
  if (!record) return storage.deleteObject(keyOf(id))
  store.set(id, { ...record, lastBackupAt: now })
}

async function forget (id) {
  if (!storage.isConfigured()) return
  try {
    await storage.deleteObject(keyOf(id))
  } catch (err) { console.error(`Database ${id} backup not deleted:`, err.message) }
}

let busy = false

async function tick (now = Date.now()) {
  const out = { saved: 0, failed: 0 }
  if (busy || !isOn()) return out
  busy = true
  try {
    for (const { id } of store.all()) {
      const record = store.get(id)
      if (!record || record.state === 'creating' || now - (record.lastBackupAt || 0) < EVERY_MS) continue
      try {
        await run(id, now)
        out.saved++
      } catch (err) {
        out.failed++
        console.error(`Database ${id} backup failed:`, err.message)
      }
    }
    if (out.failed) await outbound.alert({ title: 'ServerKit Labs: database backup failed', message: `${out.failed} database(s) were not copied` })
  } finally {
    busy = false
  }
  return out
}

function start (intervalMs = 60 * 60 * 1000) {
  setInterval(() => tick().catch((err) => console.error('database backup failed:', err.message)), intervalMs).unref()
}

module.exports = { run, forget, tick, start, keyOf, passphrase }
