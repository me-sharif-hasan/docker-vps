'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

process.env.LABS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-'))
const totp = require('../lib/totp')
const audit = require('../lib/platform/audit')

// RFC 6238 appendix B: secret "12345678901234567890", SHA1, 8 digits.
const RFC_SECRET = totp.base32Encode(Buffer.from('12345678901234567890'))

test('TOTP matches the RFC 6238 test vectors', () => {
  const cases = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037']]
  for (const [t, expected] of cases) {
    assert.equal(totp.code(RFC_SECRET, t * 1000, { digits: 8 }), expected, `t=${t}`)
  }
})

test('verify accepts current and neighbouring step, rejects others and junk', () => {
  const now = 1_700_000_000_000
  const good = totp.code(RFC_SECRET, now)
  assert.notEqual(totp.verify(RFC_SECRET, good, now), null)
  assert.notEqual(totp.verify(RFC_SECRET, totp.code(RFC_SECRET, now - 30000), now), null)
  assert.equal(totp.verify(RFC_SECRET, totp.code(RFC_SECRET, now - 120000), now), null)
  assert.equal(totp.verify(RFC_SECRET, '12345', now), null)
  assert.equal(totp.verify(RFC_SECRET, 'abcdef', now), null)
  assert.equal(totp.verify(RFC_SECRET, '', now), null)
})

test('base32 round-trips and generateSecret is 32 chars', () => {
  const buf = Buffer.from([1, 2, 3, 250, 251, 252, 0, 9])
  assert.deepEqual(totp.base32Decode(totp.base32Encode(buf)), buf)
  assert.equal(totp.generateSecret().length, 32)
  assert.throws(() => totp.base32Decode('!!!'))
})

test('audit chain verifies, and detects an edited line', () => {
  audit.record({ actor: { type: 'user', id: 'a1' }, accountId: 'a1', action: 'signin' })
  audit.record({ actor: { type: 'admin', id: 'root' }, action: 'suspend', target: 'srv1' })
  audit.record({ actor: { type: 'user', id: 'a1' }, accountId: 'a1', action: 'forward.add', meta: { port: 8080 } })
  assert.deepEqual(audit.verifyChain(), { ok: true, entries: 3, skippedLines: 0 })

  const file = path.join(process.env.LABS_DATA_DIR, 'audit.log')
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  lines[1] = lines[1].replace('suspend', 'unsuspend')
  fs.writeFileSync(file, lines.join('\n'))
  const result = audit.verifyChain()
  assert.equal(result.ok, false)
  assert.equal(result.brokenAt, 2)
})

test('audit: a user only sees their own entries', () => {
  const mine = audit.forAccount('a1')
  assert.ok(mine.length >= 1)
  assert.ok(mine.every(e => e.accountId === 'a1'))
})
