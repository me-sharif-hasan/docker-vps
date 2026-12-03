'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { Tier, computeEntitlement } = require('../lib/entitlement')

function baseSettings(overrides = {}) {
  return {
    proDeviceIds: [],
    subscriberDeviceIds: [],
    freeSessionMinutes: 30,
    proSessionMinutes: 120,
    rolloutStartedAt: new Date(2026, 0, 15).toISOString(),
    // On by default in these tests so the existing cases below keep
    // testing the feature's real behavior - the dedicated kill-switch
    // tests further down pass persistedLabsEnabled: false explicitly.
    persistedLabsEnabled: true,
    ...overrides
  }
}

test('computeEntitlement: unknown device gets the free tier, ephemeral, not persisted', () => {
  const result = computeEntitlement({ deviceId: 'd1', settings: baseSettings(), now: new Date(2026, 1, 1) })
  assert.deepEqual(result, { tier: Tier.FREE, persisted: false, durationMinutes: 30, offerEligible: false })
})

test('computeEntitlement: active subscriber always wins, even past their own lapsed grandfather window', () => {
  const settings = baseSettings({ proDeviceIds: ['d1'], subscriberDeviceIds: ['d1'] })
  const result = computeEntitlement({ deviceId: 'd1', settings, now: new Date(2026, 7, 1) })
  assert.equal(result.tier, Tier.SUBSCRIBER)
  assert.equal(result.persisted, true)
  assert.equal(result.offerEligible, false)
})

test('computeEntitlement: no deviceId is treated as free, never crashes on the membership checks', () => {
  const result = computeEntitlement({ deviceId: undefined, settings: baseSettings({ proDeviceIds: ['d1'] }), now: new Date() })
  assert.equal(result.tier, Tier.FREE)
})

// Anti-forgery: a device is NEVER granted a paid tier just by claiming
// one - only a real verified-entitlement-store record (checked against
// Play) or an explicit admin grant in settings counts.
test('computeEntitlement: no verified record and no admin grant -> free, even if the caller claims otherwise', () => {
  const result = computeEntitlement({ deviceId: 'forger', settings: baseSettings(), now: new Date() })
  assert.equal(result.tier, Tier.FREE)
  assert.equal(result.persisted, false)
})

test('computeEntitlement: an active verified subscription record grants subscriber with no admin list entry needed', () => {
  const result = computeEntitlement({
    deviceId: 'd1',
    settings: baseSettings(),
    now: new Date(),
    verifiedEntitlement: { kind: 'subscription', active: true }
  })
  assert.equal(result.tier, Tier.SUBSCRIBER)
  assert.equal(result.persisted, true)
})

test('computeEntitlement: an inactive (lapsed/refunded) verified record grants nothing', () => {
  const result = computeEntitlement({
    deviceId: 'd1',
    settings: baseSettings(),
    now: new Date(),
    verifiedEntitlement: { kind: 'subscription', active: false }
  })
  assert.equal(result.tier, Tier.FREE)
})

// Kill switch: deploying this backend ahead of the app update that
// understands a persisted lab's response shape (null expiresAt/
// timeRemainingSeconds) must not change /labs/provision's contract for a
// real user on the currently-live app build - see settings.js and
// lib/entitlement.js's own comments.
test('computeEntitlement: kill switch forces an active subscriber back to ephemeral pro duration too', () => {
  const settings = baseSettings({ subscriberDeviceIds: ['d1'], persistedLabsEnabled: false })
  const result = computeEntitlement({ deviceId: 'd1', settings, now: new Date() })
  assert.equal(result.tier, Tier.SUBSCRIBER)
  assert.equal(result.persisted, false)
  assert.equal(result.durationMinutes, 120)
})

test('computeEntitlement: kill switch does not affect the free tier at all', () => {
  const settings = baseSettings({ persistedLabsEnabled: false })
  const result = computeEntitlement({ deviceId: 'nobody', settings, now: new Date() })
  assert.deepEqual(result, { tier: Tier.FREE, persisted: false, durationMinutes: 30, offerEligible: false })
})

test('computeEntitlement: the one-time purchase never includes a saved server, only longer sessions and an offer', () => {
  const expected = { tier: Tier.LIFETIME_PRO, persisted: false, durationMinutes: 120, offerEligible: true }
  for (const now of [new Date(2026, 2, 1), new Date(2027, 2, 1)]) {
    assert.deepEqual(computeEntitlement({ deviceId: 'd1', settings: baseSettings({ proDeviceIds: ['d1'] }), now }), expected)
    assert.deepEqual(computeEntitlement({ deviceId: 'd2', settings: baseSettings(), now, verifiedEntitlement: { kind: 'lifetime_pro', active: true } }), expected)
  }
})

test('computeEntitlement: a lapsed subscription falls back to an admin one-time grant, without a server', () => {
  const result = computeEntitlement({ deviceId: 'd1', settings: baseSettings({ proDeviceIds: ['d1'] }), verifiedEntitlement: { kind: 'subscription', active: false } })
  assert.equal(result.tier, Tier.LIFETIME_PRO)
  assert.equal(result.persisted, false)
})
