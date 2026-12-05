'use strict'

const crypto = require('crypto')
const { createCollection } = require('./collection')

// Billing view for the admin (A4). The source of truth for what a user
// bought stays lib/verified-entitlement-store.js (Play-verified); this
// module adds (a) a read-only ledger built from it and (b) manual grants
// with a mandatory reason, applied by granting the device a subscriber
// entitlement through settings.subscriberDeviceIds until the grant expires.
//
// Honest limit: refunds and chargebacks are visible only if the periodic
// re-verification (lib/entitlement-reverify.js) marks a purchase inactive.
// There is no Play real-time-notification (RTDN) listener, so a refund can
// show up late.

let grants = createCollection('grants.json')
function _reset () { grants = createCollection('grants.json') }

const MAX_GRANT_DAYS = 365

function last6 (token) { return String(token || '').slice(-6) }

// verifiedStore: lib/verified-entitlement-store (all()).
function ledger (verifiedStore, now = Date.now()) {
  return verifiedStore.all().map(r => ({
    deviceId: r.deviceId,
    kind: r.kind,
    productId: r.productId,
    tokenTail: last6(r.purchaseToken),
    verifiedAt: r.verifiedAt,
    lastCheckedAt: r.lastCheckedAt,
    expiryTimeMillis: r.expiryTimeMillis ?? null,
    active: !!r.active,
    status: !r.active ? 'inactive' : (r.expiryTimeMillis && r.expiryTimeMillis < now ? 'expired' : 'active'),
    debug: !!r.debug
  })).sort((a, b) => (b.verifiedAt || 0) - (a.verifiedAt || 0))
}

function createGrant ({ deviceId, days, reason }, adminId, now = Date.now()) {
  const why = String(reason || '').trim()
  if (why.length < 5) throw new Error('A reason is required (at least 5 characters)')
  if (!deviceId || typeof deviceId !== 'string') throw new Error('deviceId is required')
  const d = Number(days)
  if (!Number.isFinite(d) || d < 1 || d > MAX_GRANT_DAYS) throw new Error(`days must be between 1 and ${MAX_GRANT_DAYS}`)
  const rec = { grantId: crypto.randomUUID(), deviceId, grantedBy: adminId, reason: why.slice(0, 300), createdAt: now, expiresAt: now + d * 86_400_000, revokedAt: null, applied: false }
  return grants.set(rec.grantId, rec)
}

function list () { return grants.all().sort((a, b) => b.createdAt - a.createdAt) }
function revoke (grantId, now = Date.now()) {
  const g = grants.get(grantId)
  if (!g) throw new Error('Grant not found')
  g.revokedAt = now
  return grants.set(grantId, g)
}

function isLive (g, now) { return !g.revokedAt && g.expiresAt > now }

// Hands this device's grants that are still running to another device.
function moveDevice (from, to, now = Date.now()) {
  const moving = grants.all().filter(g => g.deviceId === from && isLive(g, now))
  for (const g of moving) { g.deviceId = to; grants.set(g.grantId, g) }
  return moving.length
}

// Reconciles grants with settings.subscriberDeviceIds. A device the admin
// added to that list BY HAND (no grant ever applied) is never touched.
// Returns { added, removed } deviceIds; the caller saves settings.
function reconcile (settings, now = Date.now()) {
  const added = []; const removed = []
  const liveDevices = new Set(grants.filter(g => isLive(g, now)).map(g => g.deviceId))

  for (const g of grants.all()) {
    if (isLive(g, now) && !settings.subscriberDeviceIds.includes(g.deviceId)) {
      settings.subscriberDeviceIds.push(g.deviceId); g.applied = true; grants.set(g.grantId, g); added.push(g.deviceId)
    } else if (!isLive(g, now) && g.applied && !liveDevices.has(g.deviceId)) {
      settings.subscriberDeviceIds = settings.subscriberDeviceIds.filter(id => id !== g.deviceId)
      g.applied = false; grants.set(g.grantId, g); removed.push(g.deviceId)
    }
  }
  return { added, removed }
}

module.exports = { _reset, ledger, createGrant, list, revoke, reconcile, moveDevice, MAX_GRANT_DAYS }
