'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const secretBox = require('../lib/secret-box')
const { sessions } = require('../lib/session-store')
const { ownerDeviceId, callerMayAccess } = require('../lib/lab-owner')

const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)

test.afterEach(() => { delete process.env.LABS_DATA_KEY; sessions.clear() })

test('no key configured: values pass through unchanged', () => {
  assert.equal(secretBox.seal('PRIVATE'), 'PRIVATE')
  assert.equal(secretBox.open('PRIVATE'), 'PRIVATE')
})

test('with a key: seal hides the value and open restores it', () => {
  process.env.LABS_DATA_KEY = KEY_A
  const sealed = secretBox.seal('-----BEGIN PRIVATE KEY-----abc')
  assert.ok(secretBox.isSealed(sealed))
  assert.ok(!sealed.includes('PRIVATE'))
  assert.equal(secretBox.open(sealed), '-----BEGIN PRIVATE KEY-----abc')
})

test('sealing twice does not double-wrap; each seal uses a fresh iv', () => {
  process.env.LABS_DATA_KEY = KEY_A
  const once = secretBox.seal('x')
  assert.equal(secretBox.seal(once), once)
  assert.notEqual(secretBox.seal('x'), secretBox.seal('x'))
})

test('wrong key, missing key and tampering all leave the value sealed (never destroyed)', () => {
  process.env.LABS_DATA_KEY = KEY_A
  const sealed = secretBox.seal('secret')
  process.env.LABS_DATA_KEY = KEY_B
  assert.equal(secretBox.open(sealed), sealed)
  delete process.env.LABS_DATA_KEY
  assert.equal(secretBox.open(sealed), sealed)
  process.env.LABS_DATA_KEY = KEY_A
  const tampered = sealed.slice(0, -4) + 'AAAA'
  assert.equal(secretBox.open(tampered), tampered)
})

test('a malformed LABS_DATA_KEY is an error, not silent plaintext', () => {
  process.env.LABS_DATA_KEY = 'tooshort'
  assert.throws(() => secretBox.seal('x'), /32 bytes/)
})

test('ownership check is off by default: any caller passes', () => {
  sessions.set('u1', { uuid: 'u1', deviceId: 'owner' })
  assert.equal(callerMayAccess('u1', undefined, { requireDeviceHeader: false }), true)
})

test('ownership check on: only the owner device passes; others and missing header fail', () => {
  sessions.set('u1', { uuid: 'u1', deviceId: 'owner' })
  const on = { requireDeviceHeader: true }
  assert.equal(ownerDeviceId('u1'), 'owner')
  assert.equal(callerMayAccess('u1', 'owner', on), true)
  assert.equal(callerMayAccess('u1', 'someone-else', on), false)
  assert.equal(callerMayAccess('u1', undefined, on), false)
})

test('ownership check on: a server with no recorded owner is not blocked', () => {
  sessions.set('u2', { uuid: 'u2' })
  assert.equal(callerMayAccess('u2', undefined, { requireDeviceHeader: true }), true)
})
