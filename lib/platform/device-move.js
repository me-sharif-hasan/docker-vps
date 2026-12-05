'use strict'

const { settings, saveSettings } = require('../../settings')
const verifiedEntitlements = require('../verified-entitlement-store')
const persistedStore = require('../persisted-lab-store')
const accounts = require('./accounts')
const billing = require('./billing')

// A reinstall gives a phone a new device id. A real Play purchase follows it
// when the owner restores; comps, manual grants and the saved server attached
// to them have no purchase token to follow, so the admin moves them here.

const COMP_LISTS = [['proDeviceIds', 'Pro comp'], ['subscriberDeviceIds', 'subscriber comp']]

const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode })

const savedServer = (deviceId) => {
  const record = persistedStore.get(deviceId)
  return record && record.state !== 'deleted' ? record : null
}

const hasIdentity = (account) => !!(account.email || account.googleSub || account.purchaseTokenHashes.length)

// Every check happens before the first change, so a refused move changes nothing.
function check (from, to) {
  for (const id of [from, to]) {
    if (typeof id !== 'string' || !id || id.length > 128 || /\s/.test(id)) throw fail('Both device ids are required, without spaces', 400)
  }
  if (from === to) throw fail('The two device ids are the same', 400)
  if ([from, to].some(id => settings.bannedDeviceIds.includes(id))) throw fail('One of these devices is banned. Lift the ban first.', 409)
  if (savedServer(from) && savedServer(to)) throw fail('The new device already has a saved server. Delete one of the two first.', 409)
  if (verifiedEntitlements.get(from) && verifiedEntitlements.get(to)?.active) throw fail('The new device already has its own active purchase', 409)
  const source = accounts.findByDevice(from)
  const target = accounts.findByDevice(to)
  if (source && target && source.accountId !== target.accountId && hasIdentity(target)) {
    throw fail('The new device already belongs to a signed-in or paying account', 409)
  }
}

// Returns the list of what moved.
function moveDevice (from, to) {
  check(from, to)
  const moved = []

  const grantCount = billing.moveDevice(from, to)
  if (grantCount) moved.push(`${grantCount} manual grant(s)`)

  let listsChanged = false
  for (const [key, label] of COMP_LISTS) {
    if (!settings[key].includes(from)) continue
    settings[key] = [...new Set(settings[key].map(id => (id === from ? to : id)))]
    listsChanged = true
    moved.push(label)
  }
  if (listsChanged) saveSettings()

  const verified = verifiedEntitlements.get(from)
  if (verified) {
    const { deviceId, ...record } = verified
    verifiedEntitlements.set(to, record)
    verifiedEntitlements.remove(from)
    moved.push('purchase record')
  }

  if (savedServer(from)) {
    persistedStore.rebindDevice(from, to)
    moved.push('saved server')
  }

  if (!moved.length) throw fail('Nothing to move: that device has no grant, purchase or saved server', 404)

  const source = accounts.findByDevice(from)
  if (source) {
    const target = accounts.findByDevice(to)
    if (target && target.accountId !== source.accountId) accounts.merge(source, target)
    accounts.replaceDevice(source.accountId, from, to)
    moved.push('panel account')
  }
  return moved
}

module.exports = { moveDevice }
