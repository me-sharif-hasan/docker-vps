'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')

const plans = require('../lib/verified-entitlement-store')
const store = require('../lib/persisted-lab-store')
const outbound = require('../lib/platform/outbound')
const watch = require('../lib/platform/watch')

const MIN = 60 * 1000
const calm = { cpu: 5, disk: 10, ramAvailable: 2e9, ramTotal: 4e9 }
function deps (over = {}) {
  const sent = []
  return { sent, machine: () => ({ ...calm, ...over.machine }), probe: async () => over.probe || 'ok', send: async (n) => sent.push(n.message) }
}

test('high CPU is reported only after 3 minutes, once, and again when over', async () => {
  watch._reset()
  const busy = deps({ machine: { cpu: 97 } })
  await watch.check(0, busy)
  await watch.check(2 * MIN, busy)
  assert.equal(busy.sent.length, 0)
  await watch.check(3 * MIN, busy)
  await watch.check(4 * MIN, busy)
  assert.equal(busy.sent.length, 1)
  assert.match(busy.sent[0], /CPU is maxed out/)
  const after = deps()
  await watch.check(5 * MIN, after)
  assert.match(after.sent[0], /Over: CPU/)
})

test('a server that stops answering is reported', async () => {
  watch._reset()
  store.set('w1', { deviceId: 'w1', uuid: 'bbbbbbbb-0000-4000-8000-000000000001', state: 'running', sshPort: 1 })
  const d = deps({ probe: 'down' })
  await watch.check(0, d)
  await watch.check(2 * MIN, d)
  assert.match(d.sent[0], /customer server is down/)
  store.remove('w1')
})

test('existing plans are not news, a failed payment and a cancellation are', async () => {
  watch._reset()
  plans.set('p1', { kind: 'subscription', active: true, subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE' })
  const d = deps()
  await watch.check(0, d)
  assert.equal(d.sent.length, 0)
  plans.set('p1', { kind: 'subscription', active: true, subscriptionState: 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD' })
  await watch.check(MIN, d)
  assert.match(d.sent[0], /payment failed/)
  plans.set('p1', { kind: 'subscription', active: true, subscriptionState: 'SUBSCRIPTION_STATE_CANCELED' })
  await watch.check(2 * MIN, d)
  assert.match(d.sent[1], /cancelled/)
  plans.remove('p1')
})

test('a Telegram failure never shows the bot token', async () => {
  process.env.TELEGRAM_BOT_TOKEN = 'test-token'
  process.env.TELEGRAM_CHAT_ID = '1'
  outbound._setFetch(async (url) => { throw new Error(`could not reach ${url}`) })
  const r = await outbound.alert({ title: 't', message: 'm' })
  outbound._setFetch(null)
  delete process.env.TELEGRAM_BOT_TOKEN
  delete process.env.TELEGRAM_CHAT_ID
  assert.equal(r.sent, false)
  assert.doesNotMatch(r.reason, /test-token/)
})

test('a new subscription is announced once, a restore on another device is not', async () => {
  watch._reset()
  const d = deps()
  await watch.check(0, d)
  const plan = { kind: 'subscription', active: true, subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', purchaseToken: 'tok-1' }
  plans.set('n1', plan)
  await watch.check(MIN, d)
  assert.match(d.sent[0], /New subscription/)
  plans.set('n2', plan)
  await watch.check(2 * MIN, d)
  assert.equal(d.sent.length, 1)
  plans.remove('n1'); plans.remove('n2')
})
