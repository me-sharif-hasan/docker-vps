'use strict'

// A nightly encrypted copy of the platform data (accounts, purchases, plans,
// settings and secrets) in cloud storage, so losing this machine does not lose
// who paid. It is the same file the Disaster recovery page downloads and
// restores. Server disks have their own backups.
//
// The passphrase is kept here sealed with LABS_DATA_KEY so the copy can run by
// itself. The operator must also remember it: a new machine needs it typed.

const { PassThrough, Readable } = require('stream')
const { settings, saveSettings } = require('../../settings')
const secretBox = require('../secret-box')
const snapshotStore = require('../snapshot-store')
const outbound = require('../platform/outbound')
const platform = require('./platform')
const { writeArchive, checkPassphrase } = require('./archive')

const PREFIX = 'platform-backups/'
const KEEP = 14
const EVERY_MS = 24 * 60 * 60 * 1000

const stateOf = () => settings.platformBackup || null

function status () {
  const s = stateOf()
  return { on: !!s, lastAt: s?.lastAt || null, lastKey: s?.lastKey || null, lastError: s?.lastError || null }
}

function turnOn (passphrase) {
  const sealed = secretBox.seal(checkPassphrase(passphrase))
  if (!secretBox.isSealed(sealed)) throw new Error('This server has no data key, so the passphrase cannot be kept safely')
  settings.platformBackup = { passphrase: sealed }
  saveSettings()
}

function turnOff () {
  delete settings.platformBackup
  saveSettings()
}

async function run (now = Date.now()) {
  const s = stateOf()
  if (!s) throw new Error('The nightly copy is off')
  try {
    const passphrase = secretBox.open(s.passphrase)
    if (secretBox.isSealed(passphrase)) throw new Error('The saved passphrase cannot be read. Enter it again.')
    const body = Buffer.from(JSON.stringify({ files: platform.collect() }))
    const sink = new PassThrough()
    const stamp = new Date(now).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')
    const key = `${PREFIX}serverkit-platform-${stamp}.skdr`
    const [, sizeBytes] = await Promise.all([
      writeArchive(passphrase, { kind: 'platform', exportedAt: now }, Readable.from([body]), sink),
      snapshotStore.putStream(key, sink)
    ])
    if (!sizeBytes) throw new Error('The stored copy is empty')
    Object.assign(s, { lastAt: now, lastKey: key, lastError: null })
    saveSettings()
    const old = (await snapshotStore.listKeys(PREFIX)).sort().reverse().slice(KEEP)
    for (const k of old) await snapshotStore.deleteObject(k)
    return { key, sizeBytes }
  } catch (err) {
    s.lastError = String(err.message).slice(0, 200)
    saveSettings()
    throw err
  }
}

let running = false
async function tick (now = Date.now()) {
  const s = stateOf()
  if (running || !s || now - (s.lastAt || 0) < EVERY_MS) return
  running = true
  try {
    await run(now)
  } catch (err) {
    console.error('Nightly platform backup failed:', err.message)
    await outbound.alert({ title: 'ServerKit Labs: nightly data backup failed', message: err.message })
  } finally {
    running = false
  }
}

module.exports = { status, turnOn, turnOff, run, tick, KEEP, PREFIX }
