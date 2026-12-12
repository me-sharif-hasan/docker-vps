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
  const [sub, email] = token.split('|')
  return { sub, email, email_verified: true }
})

const { settings } = require('../settings')
const accounts = require('../lib/platform/accounts')
const credentials = require('../lib/platform/credentials')
const allowances = require('../lib/platform/allowances')
const plans = require('../lib/platform/plans')
const svc = require('../lib/platform/service')
const { computeEntitlement } = require('../lib/entitlement')
const panelCredentialRoutes = require('../routes/panel-credential-routes')

const DAY = allowances.DAY
const T0 = Date.UTC(2026, 0, 1)
const persisted = (deviceId) => computeEntitlement({ deviceId, settings }).persisted
const give = (email, terms = {}) => {
  const account = credentials.addByEmail(email)
  return allowances.create({ accountId: account.accountId, planId: 'app-server-1', days: 30, graceDays: 7, ...terms }, 'owner', T0)
}

settings.persistedLabsEnabled = true

test('an allowance entitles its own server until the grace days are over', () => {
  const a = give('cash@example.com')
  allowances.apply(settings, T0)
  assert.ok(persisted(a.deviceId))
  assert.equal(allowances.statusOf(a, T0 + 31 * DAY), 'grace')
  allowances.tick(settings, T0 + 31 * DAY)
  assert.ok(persisted(a.deviceId), 'still running in grace')
  allowances.tick(settings, T0 + 38 * DAY)
  assert.equal(allowances.statusOf(a, T0 + 38 * DAY), 'expired')
  assert.ok(!persisted(a.deviceId), 'the reclaim sweep now closes it')
  allowances.extend(a.allowanceId, 'owner', T0 + 40 * DAY)
  allowances.apply(settings, T0 + 40 * DAY)
  assert.ok(persisted(a.deviceId))
  assert.equal(a.periodEnd, T0 + 70 * DAY)
})

test('auto renew rolls the period, counts it unpaid, and stops when turned off', () => {
  const a = give('monthly@example.com', { autoRenew: true })
  allowances.tick(settings, T0 + 30 * DAY)
  assert.deepEqual([a.periodEnd, a.unpaid, allowances.statusOf(a, T0 + 30 * DAY)], [T0 + 60 * DAY, 1, 'active'])
  allowances.tick(settings, T0 + 30 * DAY)
  assert.equal(a.unpaid, 1, 'once per period')
  allowances.markPaid(a.allowanceId, 'owner')
  assert.equal(a.unpaid, 0)
  allowances.setAutoRenew(a.allowanceId, false, 'owner', T0 + 40 * DAY)
  allowances.tick(settings, T0 + 68 * DAY)
  assert.ok(!persisted(a.deviceId))
})

test('ending an allowance takes effect at once, and only touches its own id', () => {
  settings.subscriberDeviceIds.push('added-by-hand')
  const a = give('end@example.com')
  allowances.apply(settings, T0)
  allowances.end(a.allowanceId, 'owner', T0)
  allowances.apply(settings, T0)
  assert.ok(!persisted(a.deviceId))
  assert.ok(settings.subscriberDeviceIds.includes('added-by-hand'))
})

test('the server is sized by the plan it was given with, and one person can have two', () => {
  plans.create({ planId: 'big', name: 'Big', memoryMb: 2048, cpuCores: 2, diskGb: 20, maxPorts: 5, backupRetention: 3 })
  const a = give('two@example.com')
  const b = give('two@example.com', { planId: 'big' })
  assert.notEqual(a.deviceId, b.deviceId)
  allowances.apply(settings, T0)
  assert.equal(plans.planFor({ persisted: true }, null, b.deviceId).memoryMb, 2048)
  assert.equal(svc.planForAccount(accounts.getById(a.accountId)).kind, 'server')
})

test('only priced plans can be ordered, and approving makes the allowance', () => {
  const account = credentials.addByEmail('order@example.com')
  assert.throws(() => allowances.placeOrder(account.accountId, { planId: 'app-server-1' }), /cannot be ordered/)
  plans.update('app-server-1', { webPrice: '600 / month' })
  const o = allowances.placeOrder(account.accountId, { planId: 'app-server-1' }, T0)
  const a = allowances.approveOrder(o.orderId, { days: 30 }, 'owner', T0)
  assert.equal(a.accountId, account.accountId)
  assert.throws(() => allowances.approveOrder(o.orderId, {}, 'owner', T0), /not waiting/)
})

test('a new Google user registers on the web, unless sign-up is closed', async () => {
  const app = Fastify()
  await app.register(panelCredentialRoutes)
  const post = (url, payload) => app.inject({ method: 'POST', url, payload })
  settings.webSignupEnabled = false
  assert.equal((await post('/api/panel/signin/google', { idToken: 's-new|new@example.com' })).statusCode, 401)
  settings.webSignupEnabled = true
  const res = await post('/api/panel/signin/google', { idToken: 's-new|new@example.com' })
  assert.ok(res.json().data.token)
  assert.equal(accounts.all().filter(a => a.email === 'new@example.com').length, 1)
})

test('a setup link sets a password once', async () => {
  const app = Fastify()
  await app.register(panelCredentialRoutes)
  const account = credentials.addByEmail('link@example.com')
  const { token } = credentials.createSetupToken(account.accountId)
  const setup = (password) => app.inject({ method: 'POST', url: '/api/panel/signin/setup', payload: { token, password } })
  assert.equal((await setup('short')).statusCode, 400)
  assert.ok((await setup('a long enough one')).json().data.token)
  assert.equal((await setup('another long one')).statusCode, 400)
  const signIn = await app.inject({ method: 'POST', url: '/api/panel/signin/password', payload: { email: 'link@example.com', password: 'a long enough one' } })
  assert.ok(signIn.json().data.token)
})

test('connecting in the app joins the web account, keeping its servers', () => {
  const a = give('join@example.com')
  const webId = a.accountId
  const phone = accounts.ensureForDevice('phone-1')
  const joined = credentials.linkGoogle(phone.accountId, { sub: 's-join', email: 'join@example.com' })
  assert.equal(joined.accountId, webId)
  assert.ok(joined.deviceIds.includes('phone-1') && joined.deviceIds.includes(a.deviceId))
  assert.equal(accounts.getById(phone.accountId), null)
  assert.equal(allowances.get(a.allowanceId).accountId, webId)
})

test('two app accounts are still never joined by a Google account', () => {
  const first = accounts.ensureForDevice('phone-2')
  credentials.linkGoogle(first.accountId, { sub: 's-app', email: 'app@example.com' })
  const second = accounts.ensureForDevice('phone-3')
  assert.throws(() => credentials.linkGoogle(second.accountId, { sub: 's-app', email: 'app@example.com' }), /another account/)
})
