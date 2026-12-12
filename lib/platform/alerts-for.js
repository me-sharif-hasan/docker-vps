'use strict'

// Warnings for one device, worked out from its subscription and server each
// time they are asked for, so they disappear on their own once fixed.

const { settings } = require('../../settings')
const verifiedEntitlements = require('../verified-entitlement-store')
const persistedStore = require('../persisted-lab-store')

const DAY = 24 * 60 * 60 * 1000
const day = (ms) => new Date(ms).toISOString().slice(0, 10)
const FIX = 'Update it in Google Play, under Payments and subscriptions.'

function alertsFor (deviceId, now = Date.now()) {
  const plan = verifiedEntitlements.get(deviceId)
  const state = plan && plan.kind === 'subscription' ? plan.subscriptionState : null
  const record = persistedStore.get(deviceId)
  const server = record && record.state !== 'deleted' ? record : null
  // The date in the id brings a hidden warning back the next day.
  const alert = (key, level, title, body) => ({ id: `alert-${key}-${day(now)}`, title, body, level, createdAt: now })

  if (server && server.state === 'reclaim_grace') {
    const on = day(server.reclaimGraceStartedAt + settings.reclaimGraceDays * DAY)
    const why = state === 'SUBSCRIPTION_STATE_ON_HOLD' ? `Your payment failed. ${FIX}` : 'Your plan is not active. Renew it in the app.'
    return [alert('delete', 'urgent', `Your server will be deleted on ${on}`, `${why} Otherwise your server and its backups are deleted on ${on}.`)]
  }
  if (state === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD') {
    return [alert('payment', 'urgent', 'Your payment failed', `${FIX} Your server is stopped if the payment does not go through.`)]
  }
  if (state === 'SUBSCRIPTION_STATE_ON_HOLD') return [alert('payment', 'urgent', 'Your plan is on hold', `Your payment failed. ${FIX}`)]
  if (state === 'SUBSCRIPTION_STATE_CANCELED' && plan.active && server && plan.expiryTimeMillis) {
    return [alert('ending', 'warning', `Your plan ends on ${day(plan.expiryTimeMillis)}`,
      `Your server runs until then. Its data is then kept for ${settings.reclaimGraceDays} days and deleted unless you renew.`)]
  }
  return []
}

module.exports = { alertsFor }
