'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

process.env.LABS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-'))
const accounts = require('../lib/platform/accounts')
const totp = require('../lib/totp')

test.beforeEach(() => {
  for (const f of fs.readdirSync(process.env.LABS_DATA_DIR)) fs.rmSync(path.join(process.env.LABS_DATA_DIR, f), { force: true })
  accounts._reset()
})

test('a device gets one account, reused on the next sign-in', () => {
  const a = accounts.ensureForDevice('dev1')
  assert.equal(accounts.ensureForDevice('dev1').accountId, a.accountId)
  assert.equal(accounts.all().length, 1)
})

test('same purchase token on a new device joins the same account (reinstall)', () => {
  const a = accounts.ensureForDevice('old-phone', 'TOKEN-123')
  const b = accounts.ensureForDevice('new-phone', 'TOKEN-123')
  assert.equal(b.accountId, a.accountId)
  assert.deepEqual(accounts.getById(a.accountId).deviceIds.sort(), ['new-phone', 'old-phone'])
  assert.equal(accounts.all().length, 1)
})

test('a device that already has a free account is merged when its token matches a paid one', () => {
  const paid = accounts.ensureForDevice('phone-A', 'TOKEN-9')
  const free = accounts.ensureForDevice('phone-B')
  assert.notEqual(free.accountId, paid.accountId)
  const merged = accounts.ensureForDevice('phone-B', 'TOKEN-9')
  assert.equal(merged.accountId, paid.accountId)
  assert.equal(accounts.all().length, 1)
  assert.ok(merged.deviceIds.includes('phone-A') && merged.deviceIds.includes('phone-B'))
})

test('different tokens stay different accounts; purchase tokens are never stored in clear', () => {
  const a = accounts.ensureForDevice('d1', 'TOKEN-A')
  const b = accounts.ensureForDevice('d2', 'TOKEN-B')
  assert.notEqual(a.accountId, b.accountId)
  const raw = fs.readFileSync(path.join(process.env.LABS_DATA_DIR, 'accounts.json'), 'utf8')
  assert.ok(!raw.includes('TOKEN-A') && !raw.includes('TOKEN-B'))
})

test('email link: wrong code, right code, expiry and attempt limit', () => {
  const a = accounts.create('d')
  const { code } = accounts.beginEmailLink(a.accountId, 'Me@Example.com', 1000)
  assert.throws(() => accounts.confirmEmail(a.accountId, '000000', 2000))
  const ok = accounts.confirmEmail(a.accountId, code, 3000)
  assert.equal(ok.email, 'me@example.com')
  assert.equal(ok.emailVerified, true)

  const b = accounts.create('d2')
  const pending = accounts.beginEmailLink(b.accountId, 'b@example.com', 1000)
  assert.throws(() => accounts.confirmEmail(b.accountId, pending.code, 1000 + 16 * 60 * 1000), /expired/)

  const c = accounts.create('d3')
  accounts.beginEmailLink(c.accountId, 'c@example.com', 1000)
  for (let i = 0; i < 5; i++) assert.throws(() => accounts.confirmEmail(c.accountId, '111111', 2000), /Wrong code/)
  assert.throws(() => accounts.confirmEmail(c.accountId, '111111', 2000), /Too many/)
})

test('email: invalid address and an address already verified elsewhere are refused', () => {
  const a = accounts.create('d')
  assert.throws(() => accounts.beginEmailLink(a.accountId, 'nope'), /valid email/)
  const { code } = accounts.beginEmailLink(a.accountId, 'taken@example.com')
  accounts.confirmEmail(a.accountId, code)
  const b = accounts.create('d2')
  assert.throws(() => accounts.beginEmailLink(b.accountId, 'taken@example.com'), /already linked/)
})

test('the email code is never persisted in clear', () => {
  const a = accounts.create('d')
  const { code } = accounts.beginEmailLink(a.accountId, 'x@example.com')
  assert.ok(!fs.readFileSync(path.join(process.env.LABS_DATA_DIR, 'accounts.json'), 'utf8').includes(`"${code}"`))
})

test('2FA: enrol, sign-in check, replay refused, disable', () => {
  const a = accounts.create('d')
  const { secret } = accounts.beginTotp(a.accountId)
  const t0 = 1_700_000_000_000
  accounts.confirmTotp(a.accountId, totp.code(secret, t0), t0)
  assert.equal(accounts.getById(a.accountId).totp.enabled, true)

  const later = t0 + 60_000
  const c = totp.code(secret, later)
  assert.equal(accounts.checkTotp(a.accountId, c, later), true)
  assert.equal(accounts.checkTotp(a.accountId, c, later), false) // replay
  assert.equal(accounts.checkTotp(a.accountId, '000000', later + 60_000), false)

  const even = later + 120_000
  accounts.disableTotp(a.accountId, totp.code(secret, even), even)
  assert.equal(accounts.getById(a.accountId).totp.enabled, false)
})

test('deletion is delayed and can be undone', () => {
  const a = accounts.create('d')
  accounts.requestDeletion(a.accountId, 0)
  assert.equal(accounts.dueForDeletion(7, 6 * 86400000).length, 0)
  assert.equal(accounts.dueForDeletion(7, 7 * 86400000).length, 1)
  accounts.cancelDeletion(a.accountId)
  assert.equal(accounts.dueForDeletion(7, 99 * 86400000).length, 0)
  assert.equal(accounts.getById(a.accountId).status, 'active')
})

test('sessions: list, revoke one, revoke all but current, cannot revoke another account\'s', () => {
  const a = accounts.create('d'); const b = accounts.create('e')
  const s1 = accounts.createSession(a.accountId, 'd'); const s2 = accounts.createSession(a.accountId, 'd'); const sb = accounts.createSession(b.accountId, 'e')
  assert.equal(accounts.listSessions(a.accountId).length, 2)
  assert.equal(accounts.revokeSession(a.accountId, sb.sessionId), false)
  assert.equal(accounts.sessionActive(sb.sessionId), true)
  assert.equal(accounts.revokeSession(a.accountId, s1.sessionId), true)
  assert.equal(accounts.sessionActive(s1.sessionId), false)
  assert.equal(accounts.revokeAllSessions(a.accountId, s2.sessionId), 0)
  assert.equal(accounts.sessionActive(s2.sessionId), true)
})

test('publicView exposes no secrets or hashes', () => {
  const a = accounts.ensureForDevice('d', 'TOK')
  accounts.beginTotp(a.accountId)
  const json = JSON.stringify(accounts.publicView(accounts.getById(a.accountId)))
  for (const leak of ['secret', 'Hash', 'deviceIds', 'pendingSecret', 'codeHash']) assert.ok(!json.includes(leak), leak)
})
