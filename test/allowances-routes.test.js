'use strict'

// The whole web-only journey over the real routes: the operator adds someone,
// they choose a password, order a plan, the operator approves it.

const test = require('node:test')
const assert = require('node:assert/strict')
const Fastify = require('fastify')

process.env.JWT_SECRET = 'test-secret'
process.env.ADMIN_KEY = 'test-admin-key'

const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {} }

const { settings } = require('../settings')
const plans = require('../lib/platform/plans')
const panelRoutes = require('../routes/panel-routes')
const panelCredentialRoutes = require('../routes/panel-credential-routes')
const adminPlatformRoutes = require('../routes/admin-platform-routes')

settings.persistedLabsEnabled = true
plans.update('app-server-1', { webPrice: '600 / month' })

async function build () {
  const app = Fastify()
  await app.register(panelRoutes)
  await app.register(panelCredentialRoutes)
  await app.register(adminPlatformRoutes)
  return app
}

test('add, set password, order, approve', async () => {
  const app = await build()
  const call = async (method, url, { token, admin, payload } = {}) => {
    const headers = {}
    if (admin) headers['x-admin-key'] = 'test-admin-key'
    if (token) headers.authorization = `Bearer ${token}`
    const res = await app.inject({ method, url, headers: { host: 'panel.example', ...headers }, payload })
    return { code: res.statusCode, ...res.json() }
  }

  assert.equal((await call('GET', '/api/admin/customers')).code, 401)
  const added = await call('POST', '/api/admin/customers', { admin: true, payload: { email: 'Buyer@Example.com' } })
  assert.equal(added.code, 200, added.error)
  const token = added.data.setup.url.split('#/setup/')[1]
  assert.ok(added.data.setup.url.startsWith('https://panel.example/panel/#/setup/'))

  const signed = await call('POST', '/api/panel/signin/setup', { payload: { token, password: 'a long enough one' } })
  const session = signed.data.token
  assert.equal((await call('GET', '/api/panel/me', { token: session })).code, 200)

  const store = await call('GET', '/api/panel/store', { token: session })
  assert.deepEqual([store.data.canOrder, store.data.plans[0].price, store.data.allowances.length], [true, '600 / month', 0])

  const placed = await call('POST', '/api/panel/orders', { token: session, payload: { planId: 'app-server-1', message: 'cash' } })
  assert.equal(placed.code, 200, placed.error)

  const waiting = await call('GET', '/api/admin/customers?q=buyer', { admin: true })
  assert.equal(waiting.data.orders[0].email, 'buyer@example.com')
  const approved = await call('POST', `/api/admin/orders/${placed.data.orderId}/approve`, { admin: true, payload: { days: 30, autoRenew: true } })
  assert.equal(approved.code, 200, approved.error)
  assert.ok(settings.subscriberDeviceIds.includes(approved.data.deviceId))

  const after = await call('GET', '/api/panel/store', { token: session })
  assert.deepEqual([after.data.allowances[0].status, after.data.allowances[0].autoRenew, after.data.allowances[0].hasServer], ['active', true, false])
  assert.equal(after.data.orders[0].status, 'approved')

  // Someone else's allowance cannot be used.
  const other = await call('POST', '/api/admin/customers', { admin: true, payload: { email: 'other@example.com' } })
  const otherSession = (await call('POST', '/api/panel/signin/setup', { payload: { token: other.data.setup.url.split('#/setup/')[1], password: 'another long one' } })).data.token
  assert.equal((await call('POST', `/api/panel/allowances/${approved.data.allowanceId}/create`, { token: otherSession })).code, 404)

  const ended = await call('POST', `/api/admin/allowances/${approved.data.allowanceId}`, { admin: true, payload: { action: 'end' } })
  assert.equal(ended.data.status, 'ended')
  assert.ok(!settings.subscriberDeviceIds.includes(approved.data.deviceId))
})

test('an owner whose plan ended cannot start the server again', async () => {
  const persistedStore = require('../lib/persisted-lab-store')
  const lifecycle = require('../lib/persisted-lab-lifecycle')
  persistedStore.set('lapsed-device', { deviceId: 'lapsed-device', uuid: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', state: 'reclaim_grace' })
  assert.throws(() => lifecycle.assertPlanActive('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'), /plan has ended/)
  settings.subscriberDeviceIds.push('lapsed-device')
  assert.doesNotThrow(() => lifecycle.assertPlanActive('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'))
})
