'use strict'

const fs = require('fs')
const path = require('path')
const { loadJson, saveJson } = require('./json-store')
const { storePath } = require('./store-path')
const secretBox = require('./secret-box')

// Durable registry: deviceId -> persisted lab record. Unlike
// session-store.js's in-memory maps (deliberately wiped every restart -
// ephemeral labs have nothing worth keeping), this one MUST survive a
// restart: a persisted lab's whole point is that the owner's disk sticks
// around across app restarts and host reboots, so the record of which
// container belongs to which device has to as well.
//
// Record shape:
//   { deviceId, uuid, containerId, sshPort, projectId, publicKey,
//     privateKey, state, createdAt, lastSeenAt, reclaimGraceStartedAt,
//     snapshotKey }
// state one of: 'running' | 'stopped' | 'reclaim_grace' | 'deleted'

const STORE_FILE = storePath('persisted-labs.json')

function load () {
  const raw = loadJson(STORE_FILE, {})
  // Keys are sealed on disk when LABS_DATA_KEY is set; in memory they are
  // plaintext. A key that cannot be opened stays sealed (see secret-box.js).
  for (const record of Object.values(raw)) {
    if (record && record.privateKey) record.privateKey = secretBox.open(record.privateKey)
  }
  return new Map(Object.entries(raw))
}

const records = load()

function save () {
  const out = {}
  for (const [id, record] of records) {
    out[id] = record.privateKey ? { ...record, privateKey: secretBox.seal(record.privateKey) } : record
  }
  saveJson(STORE_FILE, out)
}

function get (deviceId) {
  return records.get(deviceId) || null
}

function set (deviceId, record) {
  records.set(deviceId, record)
  save()
}

function remove (deviceId) {
  records.delete(deviceId)
  save()
}

function all () {
  return Array.from(records.values())
}

function findByUuid (uuid) {
  for (const record of records.values()) {
    if (record.uuid === uuid) return record
  }
  return null
}

// Strips the SSH keypair before a record leaves the process (admin API
// responses) - the rest of the record (uuid, state, timestamps, snapshot
// key) is fine for an admin to see, the keypair is not.
function sanitize (record) {
  const { privateKey, publicKey, ...rest } = record
  return rest
}

// Moves a persisted lab's ownership from one deviceId to another - same
// uuid, container, snapshot, everything untouched. Used when a Play
// purchase restore proves a fresh install (new deviceId, since
// flutter_secure_storage is wiped on uninstall) is the same owner as an
// old one. No-op if there's nothing under oldDeviceId, or they're already
// the same key.
function rebindDevice (oldDeviceId, newDeviceId) {
  if (oldDeviceId === newDeviceId) return null
  const record = records.get(oldDeviceId)
  if (!record) return null
  records.delete(oldDeviceId)
  record.deviceId = newDeviceId
  records.set(newDeviceId, record)
  save()
  return record
}

module.exports = { STORE_FILE, get, set, remove, all, findByUuid, sanitize, rebindDevice }
