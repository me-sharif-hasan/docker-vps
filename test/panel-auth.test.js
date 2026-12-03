'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const jwt = require('jsonwebtoken')

process.env.JWT_SECRET = 'test-secret'
const panelAuth = require('../lib/panel-auth')

test('pairing code is single use', () => {
  const { code } = panelAuth.createPairingCode('dev-1')
  assert.deepEqual(panelAuth.redeemPairingCode(code), { deviceId: 'dev-1' })
  assert.equal(panelAuth.redeemPairingCode(code), null)
})

test('pairing code expires after the TTL', () => {
  const t0 = 1_000_000
  const { code } = panelAuth.createPairingCode('dev-2', t0)
  assert.equal(panelAuth.redeemPairingCode(code, t0 + panelAuth.CODE_TTL_MS + 1), null)
})

test('redeem ignores case, spaces and dashes', () => {
  const { code } = panelAuth.createPairingCode('dev-3')
  const typed = `${code.slice(0, 4)}-${code.slice(4)}`.toLowerCase()
  assert.deepEqual(panelAuth.redeemPairingCode(` ${typed} `), { deviceId: 'dev-3' })
})

test('unknown and empty codes are rejected', () => {
  assert.equal(panelAuth.redeemPairingCode('ZZZZZZZZ'), null)
  assert.equal(panelAuth.redeemPairingCode(''), null)
  assert.equal(panelAuth.redeemPairingCode(undefined), null)
})

test('a device keeps at most 3 live codes; the oldest is dropped', () => {
  const t0 = 2_000_000
  const first = panelAuth.createPairingCode('dev-4', t0)
  panelAuth.createPairingCode('dev-4', t0 + 1)
  panelAuth.createPairingCode('dev-4', t0 + 2)
  const fourth = panelAuth.createPairingCode('dev-4', t0 + 3)
  assert.equal(panelAuth.redeemPairingCode(first.code, t0 + 4), null)
  assert.deepEqual(panelAuth.redeemPairingCode(fourth.code, t0 + 4), { deviceId: 'dev-4' })
})

test('panel token round-trips device, account and session ids', () => {
  const token = panelAuth.signPanelToken({ deviceId: 'dev-5', accountId: 'acc-1', sid: 'sess-1' })
  const p = panelAuth.verifyPanelToken(token)
  assert.deepEqual([p.deviceId, p.accountId, p.sid], ['dev-5', 'acc-1', 'sess-1'])
})

test('a 2FA challenge token is not a session token, and a session token is not a challenge', () => {
  const challenge = panelAuth.signChallenge({ deviceId: 'd', accountId: 'a' })
  assert.throws(() => panelAuth.verifyPanelToken(challenge))
  assert.equal(panelAuth.verifyChallenge(challenge).accountId, 'a')
  const session = panelAuth.signPanelToken({ deviceId: 'd', accountId: 'a', sid: 's' })
  assert.throws(() => panelAuth.verifyChallenge(session))
})

test('a /labs token is not accepted as a panel token', () => {
  const labsToken = jwt.sign({ deviceId: 'dev-6', scope: 'panel' }, process.env.JWT_SECRET)
  assert.throws(() => panelAuth.verifyPanelToken(labsToken))
})

test('a panel token is not accepted by the /labs guard', () => {
  const token = panelAuth.signPanelToken({ deviceId: 'dev-7', accountId: 'a', sid: 's' })
  assert.throws(() => jwt.verify(token, process.env.JWT_SECRET))
})
