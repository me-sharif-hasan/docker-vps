'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Fastify = require('fastify')

test('landing page is public, fills in the store link and exposes no admin path', async () => {
  process.env.PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=test.app'
  const app = Fastify()
  await app.register(require('../routes/landing-routes'))
  const res = await app.inject('/')
  assert.equal(res.statusCode, 200)
  assert.match(res.headers['content-type'], /text\/html/)
  assert.ok(res.body.includes('https://play.google.com/store/apps/details?id=test.app'))
  assert.ok(!res.body.includes('__STORE_URL__'))
  assert.ok(!/dashboard|admin/i.test(res.body), 'landing must not link to the admin panel')
  for (const asset of ['/logo.png', '/favicon.ico']) assert.equal((await app.inject(asset)).statusCode, 200)
  await app.close()
})

test('the parked page for an empty server address is served, uncached and not indexed', async () => {
  const Fastify = require('fastify')
  const app = Fastify()
  await app.register(require('../routes/landing-routes'))
  const res = await app.inject('/_parked')
  assert.equal(res.statusCode, 200)
  assert.match(res.body, /Deploy your project/)
  assert.ok(!res.body.includes('__STORE_URL__') && !res.body.includes('__HOME_URL__'))
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.headers['x-robots-tag'], 'noindex')
  await app.close()
})
