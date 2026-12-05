'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {} }

const hostsStore = require('../lib/hosts/store')
const placement = require('../lib/hosts/placement')
const persistedStore = require('../lib/persisted-lab-store')
const { sessions } = require('../lib/session-store')
const { settings } = require('../settings')

const KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hostkeys-'))
const KEY = path.join(KEY_DIR, 'id_ed25519')
fs.writeFileSync(KEY, 'not a real key', { mode: 0o600 })

const conn = (over = {}) => ({ name: 'S1', address: '203.0.113.30', sshUser: 'ops', sshKeyPath: KEY, maxHosts: 3, ...over })
const base = { containerId: 'c', sshPort: 1, projectId: 1, publicKey: 'p', privateKey: 'k', createdAt: 1, lastSeenAt: 1, state: 'running' }

let n = 0
function ready (over = {}) {
  const h = hostsStore.add(conn({ address: `203.0.113.${40 + n++}`, ...over }))
  return hostsStore.patchInternal(h.hostId, { trusted: true, state: 'ready', enabled: true, ...over.patch })
}

test.beforeEach(() => {
  hostsStore._reset(); sessions.clear()
  for (const r of persistedStore.all()) persistedStore.remove(r.deviceId)
  settings.hostsEnabled = false; settings.masterCapacity = null
})
test.after(() => { fs.rmSync(KEY_DIR, { recursive: true, force: true }); settings.hostsEnabled = false; settings.masterCapacity = null })

// ── store ────────────────────────────────────────────────────────────
test('add: validates address, user, port, key file, capacity', () => {
  assert.throws(() => hostsStore.add(conn({ address: '-oProxyCommand=evil' })), /address/)
  assert.throws(() => hostsStore.add(conn({ address: 'a b' })), /address/)
  assert.throws(() => hostsStore.add(conn({ address: 'x;reboot' })), /address/)
  assert.throws(() => hostsStore.add(conn({ sshUser: 'Root;ls' })), /user/)
  assert.throws(() => hostsStore.add(conn({ sshPort: 70000 })), /port/)
  assert.throws(() => hostsStore.add(conn({ sshKeyPath: 'relative/key' })), /absolute/)
  assert.throws(() => hostsStore.add(conn({ sshKeyPath: '/nope/missing' })), /does not exist/)
  assert.throws(() => hostsStore.add(conn({ sshKeyPath: KEY_DIR })), /not a file/)
  assert.throws(() => hostsStore.add(conn({ maxHosts: 0 })), /whole number/)
  assert.throws(() => hostsStore.add(conn({ maxHosts: 'many' })), /whole number/)
  const loose = path.join(KEY_DIR, 'loose'); fs.writeFileSync(loose, 'x', { mode: 0o644 })
  if (process.platform !== 'win32') assert.throws(() => hostsStore.add(conn({ sshKeyPath: loose })), /readable by group/)
  assert.ok(hostsStore.add(conn({ address: 'host.example.com' })))
  assert.ok(hostsStore.add(conn({ address: '2001:db8::5' })))
})

test('a new host is untrusted, not enabled, and gets its own port range and tunnel address', () => {
  const a = hostsStore.add(conn({ address: '203.0.113.31' }))
  const b = hostsStore.add(conn({ address: '203.0.113.32' }))
  assert.deepEqual([a.trusted, a.enabled, a.state], [false, false, 'new'])
  assert.deepEqual([a.portStart, a.portEnd], [33001, 34000])
  assert.deepEqual([b.portStart, b.portEnd], [34001, 35000])
  assert.notEqual(a.tunnelIp, b.tunnelIp)
  assert.match(a.tunnelIp, /^10\.200\.0\.\d+$/)
  assert.ok(a.portStart > hostsStore.masterRange.portEnd) // never overlaps the master's 32000-33000
  assert.throws(() => hostsStore.add(conn({ address: '203.0.113.31' })), /already added/)
})

test('a host cannot be enabled before setup finished; capacity edits are validated', () => {
  const h = hostsStore.add(conn({ address: '203.0.113.33' }))
  assert.throws(() => hostsStore.update(h.hostId, { enabled: true }), /Setup Hosting/)
  assert.equal(hostsStore.update(h.hostId, { maxHosts: 9 }).maxHosts, 9)
  assert.throws(() => hostsStore.update(h.hostId, { maxHosts: -1 }), /whole number/)
  hostsStore.patchInternal(h.hostId, { state: 'ready' })
  assert.equal(hostsStore.update(h.hostId, { enabled: true }).enabled, true)
})

test('publicView never includes the known-hosts path', () => {
  const h = hostsStore.add(conn({ address: '203.0.113.34' }))
  assert.ok(!('knownHostsFile' in hostsStore.publicView(h)))
})

// ── placement ────────────────────────────────────────────────────────
test('with the switch OFF everything goes to the master, whatever is registered', () => {
  ready()
  assert.equal(placement.pickHost().hostId, 'local')
})

test('with the switch on and no slaves, still the master', () => {
  settings.hostsEnabled = true
  assert.equal(placement.pickHost().hostId, 'local')
})

test('lowest-loaded host wins; ties go to the master; free labs and saved servers count together', () => {
  settings.hostsEnabled = true
  const s = ready()
  assert.equal(placement.pickHost().hostId, 'local') // 0 vs 0: master
  persistedStore.set('d1', { ...base, deviceId: 'd1', uuid: 'u1' }) // master load 1
  assert.equal(placement.pickHost().hostId, s.hostId)
  sessions.set('lab1', { uuid: 'lab1', hostId: s.hostId }) // slave load 1
  sessions.set('lab2', { uuid: 'lab2', hostId: s.hostId }) // slave load 2
  assert.equal(placement.pickHost().hostId, 'local')
  assert.equal(placement.loadOf('local'), 1); assert.equal(placement.loadOf(s.hostId), 2)
})

test('deleted saved servers do not count; stopped ones do', () => {
  const s = ready()
  persistedStore.set('d1', { ...base, deviceId: 'd1', uuid: 'u1', hostId: s.hostId, state: 'stopped' })
  persistedStore.set('d2', { ...base, deviceId: 'd2', uuid: 'u2', hostId: s.hostId, state: 'deleted' })
  assert.equal(placement.loadOf(s.hostId), 1)
})

test('a full host is skipped; when every host is full the old "Maximum concurrent" wording is thrown', () => {
  settings.hostsEnabled = true; settings.masterCapacity = 1
  const s = ready({ maxHosts: 1 })
  persistedStore.set('d1', { ...base, deviceId: 'd1', uuid: 'u1' }) // master full
  assert.equal(placement.pickHost().hostId, s.hostId)
  persistedStore.set('d2', { ...base, deviceId: 'd2', uuid: 'u2', hostId: s.hostId }) // slave full
  assert.throws(() => placement.pickHost(), /Maximum concurrent/)
})

test('disabled, not-ready and recently-unhealthy hosts receive nothing; stale health does not exclude', () => {
  settings.hostsEnabled = true
  const a = ready()
  hostsStore.patchInternal(a.hostId, { enabled: false })
  assert.equal(placement.pickHost().hostId, 'local')
  hostsStore.patchInternal(a.hostId, { enabled: true, state: 'awaiting_oracle' })
  persistedStore.set('d1', { ...base, deviceId: 'd1', uuid: 'u1' })
  assert.equal(placement.pickHost().hostId, 'local')
  hostsStore.patchInternal(a.hostId, { state: 'ready', health: { at: Date.now(), status: 'red', checks: [] } })
  assert.equal(placement.pickHost().hostId, 'local')
  hostsStore.patchInternal(a.hostId, { health: { at: Date.now() - placement.HEALTH_FRESH_MS - 1000, status: 'red', checks: [] } })
  assert.equal(placement.pickHost().hostId, a.hostId)
})

test('hostForRecord: no hostId means the master; unknown host id throws instead of falling back', () => {
  assert.equal(placement.hostForRecord({ uuid: 'x' }).hostId, 'local')
  assert.equal(placement.hostForRecord({ hostId: 'local' }).hostId, 'local')
  const s = ready()
  assert.equal(placement.hostForRecord({ hostId: s.hostId }).hostId, s.hostId)
  assert.throws(() => placement.hostForRecord({ hostId: 'h-gone' }), /not available/)
})

test('portRangeFor: master keeps 32000-33000, slaves use their own block', () => {
  const s = ready()
  assert.deepEqual(placement.portRangeFor({ hostId: 'local', local: true }), { portStart: 32000, portEnd: 33000 })
  assert.deepEqual(placement.portRangeFor(s), { portStart: s.portStart, portEnd: s.portEnd })
})
