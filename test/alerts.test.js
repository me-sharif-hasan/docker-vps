'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')

const verified = require('../lib/verified-entitlement-store')
const store = require('../lib/persisted-lab-store')
const notifications = require('../lib/platform/notifications')
const { alertsFor } = require('../lib/platform/alerts-for')

const DAY = 24 * 60 * 60 * 1000
const sub = (state, more = {}) => ({ kind: 'subscription', active: true, subscriptionState: state, expiryTimeMillis: Date.now() + 5 * DAY, ...more })

test('a failed payment warns that user and nobody else, and clears once paid', () => {
  verified.set('late', sub('SUBSCRIPTION_STATE_IN_GRACE_PERIOD'))
  assert.equal(alertsFor('late')[0].level, 'urgent')
  assert.deepEqual(alertsFor('someone-else'), [])
  verified.set('late', sub('SUBSCRIPTION_STATE_ACTIVE'))
  assert.deepEqual(alertsFor('late'), [])
  verified.remove('late')
})

test('a server waiting to be deleted says when', () => {
  store.set('gone', { deviceId: 'gone', uuid: 'aaaaaaaa-0000-4000-8000-000000000001', state: 'reclaim_grace', reclaimGraceStartedAt: Date.UTC(2030, 0, 1) })
  assert.match(alertsFor('gone')[0].title, /deleted on 2030-01-31/)
  store.remove('gone')
})

test('a notice for one user is shown to that user only', () => {
  notifications._reset()
  verified.set('dev-one', sub('SUBSCRIPTION_STATE_ACTIVE'))
  notifications.announce({ title: 'Hi', body: 'Only you', audience: 'one', user: 'dev-one' }, 'admin')

  assert.equal(notifications.noticesFor({ deviceId: 'dev-one' }).length, 1)
  assert.equal(notifications.noticesFor({ deviceId: 'dev-two', subscriber: true }).length, 0)
  assert.equal(notifications.noticesFor().length, 0)
  assert.throws(() => notifications.announce({ title: 'x', body: 'y', audience: 'one', user: 'nobody' }, 'admin'), /No user found/)
  verified.remove('dev-one')
})

test('the picker lists a user with their email and server, and the notice is labelled with it', () => {
  notifications._reset()
  const accounts = require('../lib/platform/accounts')
  const account = accounts.create('dev-mail')
  account.email = 'someone@example.com'
  accounts.save(account)

  assert.equal(notifications.targets().find(t => t.deviceId === 'dev-mail').email, 'someone@example.com')
  assert.equal(notifications.announce({ title: 'Hi', body: 'x', audience: 'one', user: 'dev-mail' }, 'admin').user, 'someone@example.com')
})
