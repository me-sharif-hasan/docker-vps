'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Fastify = require('fastify')

const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: { SERVICE_ACCOUNT_PATH: 'unused.json' } }

const { settings } = require('../settings')
const { computeEntitlement, Tier } = require('../lib/entitlement')
const verified = require('../lib/verified-entitlement-store')
const entitlementRoutes = require('../routes/entitlement-routes')

async function build () {
  const app = Fastify()
  app.addHook('onRequest', async (request) => { request.jwtPayload = { debug: true, packageName: 'com.example' } })
  await app.register(entitlementRoutes)
  return app
}

const send = (app, deviceId, kind, purchaseToken) =>
  app.inject({ method: 'POST', url: '/labs/entitlement/verify-purchase', payload: { deviceId, kind, purchaseToken } })

const tierOf = (deviceId) => computeEntitlement({ deviceId, settings, verifiedEntitlement: verified.get(deviceId) })

test('a verified one-time purchase gives longer sessions on each of the buyer devices, never a server', async () => {
  const app = await build()
  settings.persistedLabsEnabled = true
  for (const id of ['pro-phone', 'pro-tablet']) assert.equal((await send(app, id, 'lifetime_pro', 'one-time-a')).statusCode, 200)
  for (const id of ['pro-phone', 'pro-tablet']) {
    assert.equal(tierOf(id).tier, Tier.LIFETIME_PRO)
    assert.equal(tierOf(id).durationMinutes, settings.proSessionMinutes)
    assert.equal(tierOf(id).persisted, false)
  }
})

test('sending the one-time purchase never replaces a running subscription', async () => {
  const app = await build()
  await send(app, 'both-device', 'subscription', 'sub-b')
  await send(app, 'both-device', 'lifetime_pro', 'one-time-b')
  assert.equal(tierOf('both-device').tier, Tier.SUBSCRIBER)

  verified.set('both-device', { ...verified.get('both-device'), active: false })
  await send(app, 'both-device', 'lifetime_pro', 'one-time-b')
  assert.equal(tierOf('both-device').tier, Tier.LIFETIME_PRO)
})

test('one purchase token is kept on a handful of devices only', async () => {
  const app = await build()
  for (let i = 0; i < 8; i++) {
    await send(app, `shared-${i}`, 'lifetime_pro', 'one-time-c')
    await new Promise(resolve => setTimeout(resolve, 3))
  }
  const holders = verified.all().filter(r => r.purchaseToken === 'one-time-c').map(r => r.deviceId).sort()
  assert.deepEqual(holders, ['shared-3', 'shared-4', 'shared-5', 'shared-6', 'shared-7'])
})
