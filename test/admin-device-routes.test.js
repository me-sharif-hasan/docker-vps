'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Fastify = require('fastify')

process.env.JWT_SECRET = 'test-secret'
process.env.ADMIN_KEY = 'legacy-admin-key'
const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {} }

const routes = require('../routes/admin-device-routes')
const { settings } = require('../settings')
const accounts = require('../lib/platform/accounts')
const billing = require('../lib/platform/billing')
const admins = require('../lib/platform/admins')
const verified = require('../lib/verified-entitlement-store')
const persisted = require('../lib/persisted-lab-store')

const KEY = { 'x-admin-key': 'legacy-admin-key' }
const OLD = 'old-device'
const NEW = 'new-device'

async function build () { const a = Fastify({ trustProxy: ['127.0.0.1'] }); await a.register(routes); return a }
const move = (app, from = OLD, to = NEW, headers = KEY) => app.inject({ method: 'POST', url: '/api/admin/devices/move', headers, payload: { from, to } })

test.beforeEach(() => {
  accounts._reset(); billing._reset(); admins._reset()
  for (const r of persisted.all()) persisted.remove(r.deviceId)
  for (const r of verified.all()) verified.remove(r.deviceId)
  Object.assign(settings, { proDeviceIds: [], subscriberDeviceIds: [], bannedDeviceIds: [], debugWhitelistIps: [], skipDebugPackages: false })
})

test('moving a granted device takes the grant, the saved server and the account along', async () => {
  const app = await build()
  billing.createGrant({ deviceId: OLD, days: 7, reason: 'testing' }, 'owner')
  billing.reconcile(settings)
  persisted.set(OLD, { deviceId: OLD, uuid: 'u-1', state: 'running' })
  const account = accounts.create(OLD)
  accounts.createSession(account.accountId, OLD)

  const res = await move(app)
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(settings.subscriberDeviceIds, [NEW])
  assert.equal(persisted.get(OLD), null)
  assert.equal(persisted.get(NEW).uuid, 'u-1')
  assert.equal(persisted.get(NEW).deviceId, NEW)
  assert.deepEqual(accounts.findByDevice(NEW).deviceIds, [NEW])
  assert.equal(accounts.listSessions(account.accountId).length, 0)
  // The grant still expires, now on the new device.
  billing.reconcile(settings, Date.now() + 8 * 86_400_000)
  assert.deepEqual(settings.subscriberDeviceIds, [])
})

test('a refused move changes nothing', async () => {
  const app = await build()
  settings.subscriberDeviceIds = [OLD]
  persisted.set(OLD, { deviceId: OLD, uuid: 'u-1', state: 'running' })
  persisted.set(NEW, { deviceId: NEW, uuid: 'u-2', state: 'stopped' })
  assert.equal((await move(app)).statusCode, 409)
  assert.deepEqual(settings.subscriberDeviceIds, [OLD])
  assert.equal(persisted.get(OLD).uuid, 'u-1')
  assert.equal(persisted.get(NEW).uuid, 'u-2')

  persisted.remove(NEW)
  settings.bannedDeviceIds = [OLD]
  assert.equal((await move(app)).statusCode, 409) // a ban is not shaken off by moving
  settings.bannedDeviceIds = []

  verified.set(OLD, { kind: 'subscription', active: true, purchaseToken: 't1' })
  verified.set(NEW, { kind: 'subscription', active: true, purchaseToken: 't2' })
  assert.equal((await move(app)).statusCode, 409)
  assert.equal(verified.get(NEW).purchaseToken, 't2')

  assert.equal((await move(app, 'nobody', 'someone')).statusCode, 404)
  assert.equal((await move(app, OLD, OLD)).statusCode, 400)
})

test('only an owner may move; reading needs any admin credential', async () => {
  const app = await build()
  assert.equal((await move(app, OLD, NEW, {})).statusCode, 401)
  assert.equal((await app.inject({ url: '/api/admin/devices' })).statusCode, 401)
  assert.equal((await app.inject({ url: '/api/admin/my-ip' })).statusCode, 401)
  assert.equal((await app.inject({ url: '/api/admin/devices', headers: KEY })).statusCode, 200)
})

test('my-ip reports the address the whitelist sees and flags one hidden behind Cloudflare', async () => {
  const app = await build()
  const ask = async (headers) => (await app.inject({ url: '/api/admin/my-ip', headers: { ...KEY, ...headers } })).json().data
  const direct = await ask({ 'x-forwarded-for': '203.0.113.5', 'cf-connecting-ip': '203.0.113.5' })
  assert.equal(direct.ip, '203.0.113.5')
  assert.equal(direct.hidden, false)
  const hidden = await ask({ 'x-forwarded-for': '198.51.100.1', 'cf-connecting-ip': '203.0.113.5' })
  assert.equal(hidden.hidden, true)
  assert.equal(hidden.realIp, '203.0.113.5')
})
