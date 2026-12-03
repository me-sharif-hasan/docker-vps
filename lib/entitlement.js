'use strict'

// Tier computation - pure, no I/O.

const Tier = Object.freeze({
  FREE: 'free',
  LIFETIME_PRO: 'lifetime_pro',
  SUBSCRIBER: 'subscriber'
})

// Computes what a device is entitled to right now.
//
// [verifiedEntitlement] (null, or the device's record from
// verified-entitlement-store.js) is the real, anti-forgery source of
// truth - a purchase token actually checked against the Google Play
// Developer API (see lib/play-verifier.js), kept fresh by a periodic
// re-verify sweep. settings.proDeviceIds/subscriberDeviceIds remain as an
// admin-managed override on top of that (comps, support cases) - a client
// simply claiming a tier with no verified record and no admin grant gets
// nothing, which is the actual anti-forgery property: this function never
// trusts a self-reported tier.
function computeEntitlement ({ deviceId, settings, verifiedEntitlement = null }) {
  const verifiedSubscriber = verifiedEntitlement?.kind === 'subscription' && verifiedEntitlement.active
  const verifiedLifetimePro = verifiedEntitlement?.kind === 'lifetime_pro' && verifiedEntitlement.active

  const isSubscriber = verifiedSubscriber || (!!deviceId && settings.subscriberDeviceIds.includes(deviceId))
  const isLifetimePro = verifiedLifetimePro || (!!deviceId && settings.proDeviceIds.includes(deviceId))

  // Only a subscription includes a saved server: it is a recurring cost, so
  // the one-time purchase buys longer temporary sessions and an offer.
  if (isSubscriber) {
    // Kill switch: while saved servers are off nobody is routed into them.
    const persisted = !!settings.persistedLabsEnabled
    return { tier: Tier.SUBSCRIBER, persisted, durationMinutes: persisted ? null : settings.proSessionMinutes, offerEligible: false }
  }
  if (isLifetimePro) {
    return { tier: Tier.LIFETIME_PRO, persisted: false, durationMinutes: settings.proSessionMinutes, offerEligible: true }
  }
  return { tier: Tier.FREE, persisted: false, durationMinutes: settings.freeSessionMinutes, offerEligible: false }
}

module.exports = { Tier, computeEntitlement }
