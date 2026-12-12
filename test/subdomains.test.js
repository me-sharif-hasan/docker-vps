'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')

const subs = require('../lib/platform/subdomains')
const names = require('../lib/platform/instance-names')
const persistedStore = require('../lib/persisted-lab-store')
const plans = require('../lib/platform/plans')

const PLAN = { maxSubdomains: 5 }
function server (state = 'running') {
  const uuid = crypto.randomUUID()
  persistedStore.set(`dev-${uuid}`, { deviceId: `dev-${uuid}`, uuid, state, sshPort: 32100, createdAt: Date.now() })
  return uuid
}

test.beforeEach(() => subs._reset())

test('adds a managed address by default and lists it for its server only', () => {
  const a = server(); const b = server()
  const s = subs.add(a, { name: 'my-blog', port: 3000 }, { plan: PLAN })
  assert.deepEqual({ name: s.name, port: s.port, mode: s.mode, uuid: s.uuid }, { name: 'my-blog', port: 3000, mode: 'managed', uuid: a })
  assert.equal(subs.list(a).length, 1)
  assert.equal(subs.list(b).length, 0)
  assert.equal(subs.lookup('MY-BLOG').port, 3000)
})

test('a plan without extra addresses is refused, and the limit is enforced', () => {
  const a = server()
  assert.throws(() => subs.add(a, { name: 'abc-one', port: 80 }, { plan: { maxSubdomains: 0 } }), /does not include/)
  assert.throws(() => subs.add(a, { name: 'abc-one', port: 80 }, { plan: undefined }), /does not include/)
  for (let i = 0; i < 2; i++) subs.add(a, { name: `site-${i}x`, port: 8000 + i }, { plan: { maxSubdomains: 2 } })
  assert.throws(() => subs.add(a, { name: 'site-two', port: 80 }, { plan: { maxSubdomains: 2 } }), /allows 2/)
})

test('names must be one clean label and not reserved or look like a trusted brand', () => {
  const a = server()
  for (const bad of ['ab', 'UPPER_case', 'has space', 'a'.repeat(31), '-start', 'end-', 'dou--ble', 'admin', 'www']) {
    assert.throws(() => subs.add(a, { name: bad, port: 80 }, { plan: PLAN }), undefined, bad)
  }
  for (const bad of ['paypal', 'paypal-login', 'my-google', 'login', 'secure-bank']) {
    assert.throws(() => subs.add(a, { name: bad, port: 80 }, { plan: PLAN }), /not available/, bad)
  }
})

test('ports: 1-65535, and the risky ones are refused', () => {
  const a = server()
  for (const bad of [0, 65536, -1, 1.5, 'x', null, 22, 25, 445]) {
    assert.throws(() => subs.add(a, { name: 'port-test', port: bad }, { plan: PLAN }), undefined, String(bad))
  }
  assert.equal(subs.add(a, { name: 'port-test', port: '8080' }, { plan: PLAN }).port, 8080)
})

test('names are unique across servers and cannot collide with a server\'s own address', () => {
  const a = server(); const b = server()
  subs.add(a, { name: 'taken-one', port: 80 }, { plan: PLAN })
  assert.throws(() => subs.add(b, { name: 'taken-one', port: 80 }, { plan: PLAN }), /already taken/)
  const own = names.nameFor(b)
  assert.throws(() => subs.add(a, { name: own, port: 80 }, { plan: PLAN }), /already taken/)
  // and a server cannot rename itself onto someone's extra address
  assert.throws(() => names.rename(b, 'taken-one'), /already taken/)
})

test('deleting frees the name at once for anyone', () => {
  const a = server(); const b = server()
  subs.add(a, { name: 'free-me', port: 80 }, { plan: PLAN })
  subs.remove(a, 'free-me')
  assert.equal(subs.lookup('free-me'), null)
  assert.equal(subs.add(b, { name: 'free-me', port: 81 }, { plan: PLAN }).uuid, b)
  assert.throws(() => subs.remove(a, 'free-me'), /not found/) // not a's any more
})

test('a name whose server is deleted is free again', () => {
  const a = server(); const b = server()
  subs.add(a, { name: 'gone-soon', port: 80 }, { plan: PLAN })
  const rec = persistedStore.findByUuid(a); rec.state = 'deleted'; persistedStore.set(rec.deviceId, rec)
  assert.equal(subs.lookup('gone-soon'), null)
  assert.equal(subs.add(b, { name: 'gone-soon', port: 80 }, { plan: PLAN }).uuid, b)
})

test('update changes port and mode of your own address only; mode is validated', () => {
  const a = server(); const b = server()
  subs.add(a, { name: 'edit-me', port: 80 }, { plan: PLAN })
  const u = subs.update(a, 'edit-me', { port: 9000, mode: 'passthrough' })
  assert.deepEqual([u.port, u.mode], [9000, 'passthrough'])
  assert.throws(() => subs.update(a, 'edit-me', { mode: 'weird' }), /managed or passthrough/)
  assert.throws(() => subs.update(b, 'edit-me', { port: 1 }), /not found/)
})

test('a suspended address stops serving but is still listed', () => {
  const a = server()
  subs.add(a, { name: 'bad-actor', port: 80 }, { plan: PLAN })
  subs.setSuspended('bad-actor', true)
  assert.equal(subs.lookup('bad-actor'), null)
  assert.equal(subs.list(a).length, 1)
  subs.setSuspended('bad-actor', false)
  assert.ok(subs.lookup('bad-actor'))
})

test('plans carry maxSubdomains: 20 for the app server, 0 for a free lab', () => {
  assert.equal(plans.get('app-server-1').maxSubdomains, 20)
  assert.equal(plans.get('free-lab').maxSubdomains, 0)
})
