'use strict'

const { settings } = require('../../../settings')
const { computeEntitlement, Tier } = require('../../entitlement')
const verifiedEntitlements = require('../../verified-entitlement-store')
const accounts = require('../accounts')

// What the free plan and Builder each get. Builder is the subscription.

const MB = 1024 * 1024
const FREE = 'free'
const BUILDER = 'builder'

const isSubscriber = (deviceId) => computeEntitlement({ deviceId, settings, verifiedEntitlement: verifiedEntitlements.get(deviceId) }).tier === Tier.SUBSCRIBER

function devicesOf (accountId, extra = []) {
  const account = accounts.getById(accountId)
  return [...new Set([...(account ? account.deviceIds : []), ...extra])]
}

const tierOf = (accountId, extra) => (devicesOf(accountId, extra).some(isSubscriber) ? BUILDER : FREE)

function limits (tier) {
  if (tier !== BUILDER) {
    return {
      warnBytes: settings.databaseWarnMb * MB,
      readOnlyBytes: settings.databaseReadOnlyMb * MB,
      blockBytes: settings.databaseBlockMb * MB,
      connections: settings.databaseConnections
    }
  }
  const size = settings.databaseBuilderMb * MB
  return { warnBytes: size * 0.8, readOnlyBytes: size, blockBytes: size * 1.2, connections: settings.databaseBuilderConnections }
}

module.exports = { MB, FREE, BUILDER, tierOf, limits, devicesOf }
