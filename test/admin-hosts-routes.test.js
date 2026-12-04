'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Fastify = require('fastify')

process.env.JWT_SECRET = 'test-secret'
process.env.ADMIN_KEY = 'legacy-admin-key'
const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {} }

const routes = require('../routes/admin-hosts-routes')
const hostsStore = require('../lib/hosts/store')
const setup = require('../lib/hosts/setup')
const admins = require('../lib/platform/admins')
const audit = require('../lib/platform/audit')
const persistedStore = require('../lib/persisted-lab-store')
const { settings } = require('../settings')
const { install, uninstall } = require('./helpers/fake-exec')

const KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'routekeys2-'))
const KEY = path.join(KEY_DIR, 'k')
fs.writeFileSync(KEY, 'x', { mode: 0o600 })
const KEYH = { 'x-admin-key': 'legacy-admin-key' }
const PW = 'correct horse battery'
const ORACLE_PUB = 'C'.repeat(43) + '='

async function build () { const a = Fastify(); await a.register(routes); return a }
const j = (r) => r.json().data
const body = (over = {}) => ({ name: 'Slave', address: '203.0.113.80', sshUser: 'ops', sshKeyPath: KEY, maxHosts: 4, ...over })

test.beforeEach(() => {
  hostsStore._reset(); setup._jobs.clear(); admins._reset()
  process.env.ADMIN_KEY = 'legacy-admin-key'; delete process.env.DISABLE_ADMIN_KEY
  Object.assign(settings, { hostsEnabled: false, masterCapacity: null })
  Object.assign(settings.oracle, { wgPublicKey: '', wgEndpoint: '', publicIp: '', autoConfigure: false, knownHostsFile: '', address: '', sshUser: '', sshKeyPath: '', hostKeyFingerprint: '', pendingHostKey: '', pendingFingerprint: '' })
})
test.afterEach(uninstall)
test.after(() => { fs.rmSync(KEY_DIR, { recursive: true, force: true }); Object.assign(settings, { hostsEnabled: false, masterCapacity: null }) })

async function loginAs (app, username, role) {
  admins.create({ username, password: PW, role })
  const r = await admins.login(username, PW)
  return { authorization: `Bearer ${r.token}` }
}

test('no credentials: 401 on every route; viewer can read but not change; owner can change', async () => {
  const app = await build()
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/hosts' })).statusCode, 401)
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/hosts', payload: body() })).statusCode, 401)
  const viewer = await loginAs(app, 'vera', 'viewer')
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/hosts', headers: viewer })).statusCode, 200)
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/hosts/health', headers: viewer })).statusCode, 200)
  for (const [method, url, payload] of [['POST', '/api/admin/hosts', body()], ['PUT', '/api/admin/hosts/settings', { enabled: true }], ['PUT', '/api/admin/hosts/oracle', {}], ['POST', '/api/admin/hosts/health-check', {}]]) {
    assert.equal((await app.inject({ method, url, headers: viewer, payload })).statusCode, 403, `${method} ${url}`)
  }
  const support = await loginAs(app, 'sam', 'support')
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/hosts', headers: support, payload: body() })).statusCode, 403, 'support is not enough: a host runs customer servers')
})

test('add: bad input is rejected with a clear message and nothing is stored; good input is audited', async () => {
  const app = await build()
  for (const bad of [{ address: '-oProxyCommand=x' }, { sshUser: 'a b' }, { sshKeyPath: '/missing' }, { maxHosts: 0 }]) {
    const r = await app.inject({ method: 'POST', url: '/api/admin/hosts', headers: KEYH, payload: body(bad) })
    assert.equal(r.statusCode, 400, JSON.stringify(bad)); assert.ok(r.json().error)
  }
  assert.equal(hostsStore.all().length, 0)
  const ok = await app.inject({ method: 'POST', url: '/api/admin/hosts', headers: KEYH, payload: body() })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.equal(j(ok).state, 'new'); assert.equal(j(ok).enabled, false)
  assert.ok(!ok.body.includes('knownHostsFile'))
  assert.ok(audit.recent(10).some(e => e.action === 'admin.host.add'))
})

test('list shows load, the master, the IP Proxy settings (no pending key line) and the health summary', async () => {
  const app = await build()
  await app.inject({ method: 'POST', url: '/api/admin/hosts', headers: KEYH, payload: body() })
  settings.oracle.pendingHostKey = 'SECRET-KEY-LINE'
  const d = j(await app.inject({ method: 'GET', url: '/api/admin/hosts', headers: KEYH }))
  assert.equal(d.hosts.length, 1); assert.equal(d.hosts[0].load, 0)
  assert.equal(d.master.hostId, 'local'); assert.equal(d.enabled, false)
  assert.ok(d.summary.status)
  assert.ok(!JSON.stringify(d).includes('SECRET-KEY-LINE'))
  settings.oracle.pendingHostKey = ''
})

test('enabling a host that has not finished setup is refused; once ready it works', async () => {
  const app = await build()
  const h = j(await app.inject({ method: 'POST', url: '/api/admin/hosts', headers: KEYH, payload: body() }))
  const patch = (payload) => app.inject({ method: 'PATCH', url: `/api/admin/hosts/${h.hostId}`, headers: KEYH, payload })
  assert.equal((await patch({ enabled: true })).statusCode, 400)
  assert.equal((await patch({ maxHosts: 12 })).statusCode, 200)
  assert.equal((await patch({ maxHosts: 0 })).statusCode, 400)
  hostsStore.patchInternal(h.hostId, { state: 'ready' })
  assert.equal(j(await patch({ enabled: true })).enabled, true)
})

test('a host that still holds servers cannot be removed; an empty one can', async () => {
  const app = await build()
  const h = j(await app.inject({ method: 'POST', url: '/api/admin/hosts', headers: KEYH, payload: body() }))
  persistedStore.set('dx', { deviceId: 'dx', uuid: 'u-dx', hostId: h.hostId, state: 'running' })
  try {
    const refused = await app.inject({ method: 'DELETE', url: `/api/admin/hosts/${h.hostId}`, headers: KEYH })
    assert.equal(refused.statusCode, 409); assert.match(refused.json().error, /still has servers/)
  } finally { persistedStore.remove('dx') }
  const ok = await app.inject({ method: 'DELETE', url: `/api/admin/hosts/${h.hostId}`, headers: KEYH })
  assert.equal(ok.statusCode, 200); assert.match(j(ok).reminder, /not removed/)
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/admin/hosts/${h.hostId}`, headers: KEYH })).statusCode, 404)
})

test('trust: fetch then confirm with the right fingerprint; a wrong one is refused and logged as nothing', async () => {
  const app = await build()
  const h = j(await app.inject({ method: 'POST', url: '/api/admin/hosts', headers: KEYH, payload: body() }))
  install({ exec: (cmd) => (cmd === 'ssh-keyscan' ? { stdout: '203.0.113.80 ssh-ed25519 AAAAB\n' } : { stdout: '' }), spawn: (cmd) => (cmd === 'ssh-keygen' ? { stdout: '256 SHA256:fp1 x (ED25519)\n', code: 0 } : { code: 0 }) })
  assert.equal(j(await app.inject({ method: 'POST', url: `/api/admin/hosts/${h.hostId}/trust/fetch`, headers: KEYH })).fingerprint, 'SHA256:fp1')
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/hosts/${h.hostId}/trust/confirm`, headers: KEYH, payload: { fingerprint: 'SHA256:other' } })).statusCode, 400)
  const ok = await app.inject({ method: 'POST', url: `/api/admin/hosts/${h.hostId}/trust/confirm`, headers: KEYH, payload: { fingerprint: 'SHA256:fp1' } })
  assert.equal(j(ok).trusted, true)
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/hosts/nope/trust/fetch', headers: KEYH })).statusCode, 404)
})

test('setup: needs trust and IP Proxy settings; starts a job whose progress can be read', async () => {
  const app = await build()
  const h = j(await app.inject({ method: 'POST', url: '/api/admin/hosts', headers: KEYH, payload: body() }))
  assert.equal((await app.inject({ method: 'GET', url: `/api/admin/hosts/${h.hostId}/setup`, headers: KEYH })).statusCode, 404)
  const start = await app.inject({ method: 'POST', url: `/api/admin/hosts/${h.hostId}/setup`, headers: KEYH })
  assert.equal(start.statusCode, 200)
  await new Promise(r => setTimeout(r, 30))
  const progress = j(await app.inject({ method: 'GET', url: `/api/admin/hosts/${h.hostId}/setup`, headers: KEYH }))
  assert.equal(progress.state, 'failed'); assert.match(progress.error, /Trust the host key/)
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/hosts/nope/setup', headers: KEYH })).statusCode, 404)
})

test('settings: the switch and the master capacity are validated', async () => {
  const app = await build()
  const put = (payload) => app.inject({ method: 'PUT', url: '/api/admin/hosts/settings', headers: KEYH, payload })
  assert.equal((await put({ enabled: 'yes' })).statusCode, 400)
  assert.equal((await put({ masterCapacity: 0 })).statusCode, 400)
  assert.equal((await put({ masterCapacity: 2.5 })).statusCode, 400)
  assert.equal(settings.hostsEnabled, false)
  assert.equal((await put({ enabled: true, masterCapacity: 20 })).statusCode, 200)
  assert.equal(settings.hostsEnabled, true); assert.equal(settings.masterCapacity, 20)
  assert.equal((await put({ masterCapacity: null })).statusCode, 200)
  assert.equal(settings.masterCapacity, null)
})

test('oracle settings: each field validated; changing the address forgets the trusted key; automatic changes need a trusted key', async () => {
  const app = await build()
  const put = (payload) => app.inject({ method: 'PUT', url: '/api/admin/hosts/oracle', headers: KEYH, payload })
  for (const bad of [{ wgPublicKey: 'short' }, { wgEndpoint: 'no-port' }, { wgInterface: 'Bad Name' }, { tunnelPrefix: '10.200.0' }, { publicIp: 'not-an-ip' }, { autoConfigure: 'yes' }]) {
    assert.equal((await put(bad)).statusCode, 400, JSON.stringify(bad))
  }
  assert.equal((await put({ autoConfigure: true })).statusCode, 400)
  const good = await put({ wgPublicKey: ORACLE_PUB, wgEndpoint: '198.51.100.9:51820', publicIp: '198.51.100.9', wgInterface: 'wg0', tunnelPrefix: '10.200.0.' })
  assert.equal(good.statusCode, 200, good.body)
  assert.equal(j(good).setupReady, true)
  settings.oracle.knownHostsFile = '/x'; settings.oracle.hostKeyFingerprint = 'SHA256:old'; settings.oracle.address = '198.51.100.9'
  const moved = await put({ address: '198.51.100.10', sshUser: 'ubuntu', sshKeyPath: KEY })
  assert.equal(moved.statusCode, 200, moved.body)
  assert.equal(j(moved).trusted, false, 'a different machine must be trusted again')
  assert.ok(audit.recent(10).some(e => e.action === 'admin.host.oracle_update'))
})
