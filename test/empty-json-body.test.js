'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Fastify = require('fastify')
const { register } = require('../lib/empty-json-body')

function build (withFix) {
  const app = Fastify()
  if (withFix) register(app)
  app.delete('/x/:id', async (req) => ({ ok: true, id: req.params.id }))
  app.post('/x', async (req) => ({ ok: true, body: req.body ?? null }))
  return app
}

const JSON_CT = { 'content-type': 'application/json' }

test('baseline: without the fix a bodyless JSON DELETE is the 400 we saw in production', async () => {
  const app = build(false)
  const res = await app.inject({ method: 'DELETE', url: '/x/1', headers: JSON_CT })
  assert.equal(res.statusCode, 400)
})

test('with the fix a bodyless JSON DELETE reaches the handler', async () => {
  const app = build(true)
  const res = await app.inject({ method: 'DELETE', url: '/x/1', headers: JSON_CT })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().id, '1')
})

test('with the fix a bodyless JSON POST reaches the handler', async () => {
  const app = build(true)
  const res = await app.inject({ method: 'POST', url: '/x', headers: JSON_CT })
  assert.equal(res.statusCode, 200)
})

test('a real JSON body is still parsed', async () => {
  const app = build(true)
  const res = await app.inject({ method: 'POST', url: '/x', headers: JSON_CT, payload: '{"a":1}' })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json().body, { a: 1 })
})

test('a malformed JSON body is still rejected', async () => {
  const app = build(true)
  const res = await app.inject({ method: 'POST', url: '/x', headers: JSON_CT, payload: '{bad' })
  assert.equal(res.statusCode, 400)
})
