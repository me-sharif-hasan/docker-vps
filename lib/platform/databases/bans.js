'use strict'

const { settings, saveSettings } = require('../../../settings')

// Who may no longer have a database.

const list = () => settings.databaseBans
const isBanned = (accountId) => list().some((b) => b.accountId === accountId)

function add (accountId, reason) {
  if (isBanned(accountId)) return
  settings.databaseBans.push({ accountId, reason: String(reason || '').slice(0, 200), at: Date.now() })
  saveSettings()
}

function remove (accountId) {
  settings.databaseBans = list().filter((b) => b.accountId !== accountId)
  saveSettings()
}

// Also closes the door to labs and everything else, using the existing lists.
function blockEverywhere (deviceIds, ips) {
  for (const id of deviceIds) if (!settings.bannedDeviceIds.includes(id)) settings.bannedDeviceIds.push(id)
  for (const ip of ips) if (ip && !settings.bannedIps.includes(ip)) settings.bannedIps.push(ip)
  saveSettings()
}

module.exports = { list, isBanned, add, remove, blockEverywhere }
