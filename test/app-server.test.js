'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Fastify = require('fastify')

process.env.JWT_SECRET = 'test-secret'
process.env.GOOGLE_WEB_CLIENT_ID = 'web-client.example'

const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {} }

const google = require('../lib/platform/google-identity')
google._setVerifier(async (token) => {
  const [sub, email, verified] = token.split('|')
  if (!email) throw new Error('bad token')
  return { sub, email, email_verified: verified !== 'unverified' }
})

const { settings } = require('../settings')
const persistedStore = require('../lib/persisted-lab-store')
const verifiedEntitlements = require('../lib/verified-entitlement-store')
const accounts = require('../lib/platform/accounts')
const credentials = require('../lib/platform/credentials')
const appServerRoutes = require('../routes/app-server-routes')
const panelCredentialRoutes = require('../routes/panel-credential-routes')

const SRV = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const TOKEN = 'sub-1|owner@example.com'
const PASSWORD = 'correct horse battery'

async function build () {
  const app = Fastify()
  await app.register(appServerRoutes)
  await app.register(panelCredentialRoutes)
  return app
}

function seed (deviceId, uuid) {
  verifiedEntitlements.set(deviceId, { kind: 'subscription', active: true, purchaseToken: `pt-${deviceId}`, productId: 'serverkit_pro_plus' })
  persistedStore.set(deviceId, { deviceId, uuid, state: 'running', sshPort: 32001, privateKey: 'KEY' })
}

const post = (app, url, payload) => app.inject({ method: 'POST', url, payload })

test('status reports subscription and saved server without secrets', async () => {
  const app = await build()
  seed('dev-a', SRV)
  settings.persistedLabsEnabled = true
  const res = await app.inject({ method: 'GET', url: '/labs/app-server?deviceId=dev-a' })
  const { server, ...rest } = res.json().data
  assert.deepEqual(rest, { subscribed: true, available: true })
  assert.deepEqual({ uuid: server.uuid, state: server.state }, { uuid: SRV, state: 'running' })
  assert.match(server.name, /^[a-z]+-[a-z]+-[0-9a-f]{4}$/)
  assert.ok(!res.body.includes('KEY'))
})

test('a subscriber is still reported as one while saved servers are off', async () => {
  const app = await build()
  seed('dev-b', OTHER)
  settings.persistedLabsEnabled = false
  const res = await app.inject({ method: 'GET', url: '/labs/app-server?deviceId=dev-b' })
  assert.equal(res.json().data.subscribed, true)
  assert.equal(res.json().data.available, false)
})

test('linking Google needs the device AND its own server uuid', async () => {
  const app = await build()
  seed('dev-a', SRV)
  const wrong = await post(app, '/labs/panel/google', { deviceId: 'dev-a', uuid: OTHER, idToken: TOKEN })
  assert.equal(wrong.statusCode, 404)
  const stranger = await post(app, '/labs/panel/google', { deviceId: 'dev-x', uuid: SRV, idToken: TOKEN })
  assert.equal(stranger.statusCode, 404)
})

test('link, set password, then sign in with both methods', async () => {
  const app = await build()
  seed('dev-a', SRV)
  const link = await post(app, '/labs/panel/google', { deviceId: 'dev-a', uuid: SRV, idToken: TOKEN })
  assert.deepEqual(link.json().data, { email: 'owner@example.com', googleLinked: true, hasPassword: false })

  const short = await post(app, '/labs/panel/password', { deviceId: 'dev-a', uuid: SRV, idToken: TOKEN, password: 'short' })
  assert.equal(short.statusCode, 400)
  const foreign = await post(app, '/labs/panel/password', { deviceId: 'dev-a', uuid: SRV, idToken: 'sub-2|else@example.com', password: PASSWORD })
  assert.equal(foreign.statusCode, 400)

  const set = await post(app, '/labs/panel/password', { deviceId: 'dev-a', uuid: SRV, idToken: TOKEN, password: PASSWORD })
  assert.equal(set.json().data.hasPassword, true)
  const stored = accounts.findByDevice('dev-a')
  assert.ok(stored.passwordHash.startsWith('scrypt$'))
  assert.ok(!JSON.stringify(stored).includes(PASSWORD))
  assert.ok(!('passwordHash' in accounts.publicView(stored)))

  const withGoogle = await post(app, '/api/panel/signin/google', { idToken: TOKEN })
  assert.ok(withGoogle.json().data.token)
  const withPassword = await post(app, '/api/panel/signin/password', { email: 'OWNER@example.com', password: PASSWORD })
  assert.ok(withPassword.json().data.token)
})

test('2FA is still asked for after Google or password', async () => {
  const app = await build()
  const account = accounts.findByDevice('dev-a')
  account.totp.enabled = true
  accounts.save(account)
  for (const [url, payload] of [
    ['/api/panel/signin/google', { idToken: TOKEN }],
    ['/api/panel/signin/password', { email: 'owner@example.com', password: PASSWORD }]
  ]) {
    const data = (await post(app, url, payload)).json().data
    assert.equal(data.needsTotp, true)
    assert.equal(data.token, undefined)
  }
  account.totp.enabled = false
  accounts.save(account)
})

test('unverified Google accounts are refused, and unknown ones when sign-up is closed', async () => {
  const app = await build()
  settings.webSignupEnabled = false
  assert.equal((await post(app, '/api/panel/signin/google', { idToken: 'sub-9|new@example.com' })).statusCode, 401)
  assert.equal((await post(app, '/api/panel/signin/google', { idToken: 'sub-1|owner@example.com|unverified' })).statusCode, 401)
})

test('repeated wrong passwords lock the account, with the same answer as unknown email', async () => {
  const now = Date.now()
  let wrong
  for (let i = 0; i < credentials.MAX_FAILURES; i++) {
    wrong = await credentials.checkPassword('owner@example.com', 'nope-nope', now).catch(e => e.message)
  }
  const locked = await credentials.checkPassword('owner@example.com', PASSWORD, now).catch(e => e.message)
  const unknown = await credentials.checkPassword('nobody@example.com', PASSWORD, now).catch(e => e.message)
  assert.equal(locked, wrong)
  assert.equal(unknown, wrong)
  const later = await credentials.checkPassword('owner@example.com', PASSWORD, now + credentials.LOCK_MS + 1)
  assert.equal(later.email, 'owner@example.com')
})

test('one Google account cannot be attached to two accounts', async () => {
  const app = await build()
  seed('dev-c', OTHER)
  const res = await post(app, '/labs/panel/google', { deviceId: 'dev-c', uuid: OTHER, idToken: TOKEN })
  assert.equal(res.statusCode, 400)
})

test('a server gets a generated name that its owner can change to a free one', async () => {
  const app = await build()
  settings.persistedLabsEnabled = true
  const one = '11111111-1111-4111-8111-111111111111'
  const two = '22222222-2222-4222-8222-222222222222'
  seed('dev-n1', one)
  seed('dev-n2', two)
  const nameOf = async (id) => (await app.inject({ method: 'GET', url: `/labs/app-server?deviceId=${id}` })).json().data.server.name
  const first = await nameOf('dev-n1')
  assert.equal(await nameOf('dev-n1'), first)
  assert.notEqual(await nameOf('dev-n2'), first)

  const rename = (deviceId, uuid, name) => post(app, '/labs/app-server/name', { deviceId, uuid, name })
  assert.equal((await rename('dev-n1', one, '  My-Bot ')).json().data.name, 'my-bot')
  assert.equal((await rename('dev-n1', one, 'my-bot')).statusCode, 200)
  assert.equal((await rename('dev-n2', two, 'MY-BOT')).statusCode, 409)
  assert.equal((await rename('dev-n2', two, 'admin')).statusCode, 409)
  for (const bad of ['ab', '-abc', 'abc-', 'a--b', 'has space', 'x'.repeat(31)]) {
    assert.equal((await rename('dev-n2', two, bad)).statusCode, 400, bad)
  }
  assert.equal((await rename('dev-n2', one, 'stolen')).statusCode, 404)

  persistedStore.remove('dev-n1')
  assert.equal((await rename('dev-n2', two, 'my-bot')).statusCode, 200)
})

test('extra addresses: a subscriber adds, edits and deletes them; others cannot touch them', async () => {
  const app = await build()
  seed('dev-sub', SRV)
  settings.sitesDomain = 'example.link'
  require('../lib/platform/subdomains')._reset()
  const base = { deviceId: 'dev-sub', uuid: SRV }

  const r0 = await post(app, '/labs/app-server/subdomains', base)
  const empty = r0.json().data
  assert.equal(empty.limit, 20)
  assert.deepEqual(empty.items, [])

  const r1 = await post(app, '/labs/app-server/subdomains/add', { ...base, name: 'my-shop', port: 3000 })
  const added = r1.json().data
  assert.deepEqual(added.items.map(i => [i.name, i.host, i.port, i.mode]), [['my-shop', 'my-shop.example.link', 3000, 'managed']])

  const edited = (await post(app, '/labs/app-server/subdomains/update', { ...base, name: 'my-shop', port: 4000, mode: 'passthrough' })).json().data
  assert.deepEqual([edited.items[0].port, edited.items[0].mode], [4000, 'passthrough'])

  const dup = await post(app, '/labs/app-server/subdomains/add', { ...base, name: 'my-shop', port: 1 })
  assert.equal(dup.statusCode, 409)
  const bad = await post(app, '/labs/app-server/subdomains/add', { ...base, name: 'paypal', port: 80 })
  assert.equal(bad.statusCode, 409)

  // wrong device / wrong server cannot see or change it
  const other = await post(app, '/labs/app-server/subdomains/remove', { deviceId: 'dev-x', uuid: SRV, name: 'my-shop' })
  assert.equal(other.statusCode, 404)

  const gone = (await post(app, '/labs/app-server/subdomains/remove', { ...base, name: 'my-shop' })).json().data
  assert.deepEqual(gone.items, [])
  assert.equal(require('../lib/platform/subdomains').lookup('my-shop'), null)
})

test('a plan with no extra addresses refuses to add one', async () => {
  const app = await build()
  persistedStore.set('dev-free', { deviceId: 'dev-free', uuid: OTHER, state: 'running', sshPort: 32002, privateKey: 'K' })
  const res = await post(app, '/labs/app-server/subdomains/add', { deviceId: 'dev-free', uuid: OTHER, name: 'free-try', port: 80 })
  assert.ok([403, 404].includes(res.statusCode), String(res.statusCode))
})

test('power: owner can start, stop and restart; a stranger and bad actions cannot', async () => {
  const app = await build()
  seed('dev-pw', SRV)
  const lifecycle = require('../lib/persisted-lab-lifecycle')
  const calls = []
  lifecycle.startServer = async (u) => { calls.push(['start', u]) }
  lifecycle.forceStopServer = async (u) => { calls.push(['stop', u]) }
  lifecycle.forceRestartServer = async (u) => { calls.push(['restart', u]) }
  const base = { deviceId: 'dev-pw', uuid: SRV }
  for (const action of ['start', 'stop', 'restart']) {
    const res = await post(app, '/labs/app-server/power', { ...base, action })
    assert.equal(res.statusCode, 200, action)
    assert.equal(res.json().data.state, 'running')
  }
  assert.deepEqual(calls.map(c => c[0]), ['start', 'stop', 'restart'])
  assert.equal((await post(app, '/labs/app-server/power', { ...base, action: 'reinstall' })).statusCode, 400)
  assert.equal((await post(app, '/labs/app-server/power', { deviceId: 'dev-x', uuid: SRV, action: 'stop' })).statusCode, 404)
  lifecycle.forceStopServer = async () => { throw new Error('podman stop abc: exploded') }
  const failed = await post(app, '/labs/app-server/power', { ...base, action: 'stop' })
  assert.equal(failed.statusCode, 400)
  assert.ok(!/podman/.test(failed.body))
  lifecycle.forceStopServer = async () => { throw new Error('Another operation is already running on this server. Try again in a minute.') }
  assert.equal((await post(app, '/labs/app-server/power', { ...base, action: 'stop' })).statusCode, 409)
})
