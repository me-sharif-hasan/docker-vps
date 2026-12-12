'use strict'

// The IPv4 address customers put in the A record of their own root domain.
// Changing it must not break the records they already have, so an old address
// stays accepted until the grace period ends. The old address has to keep
// forwarding traffic for that long; this module only remembers the promise.

const net = require('net')

const DAY = 24 * 60 * 60 * 1000
const MAX_GRACE_DAYS = 365

function current (settings) { return settings.customerIp || settings.publicIp || null }

function previous (settings, now = Date.now()) {
  return (settings.customerIpPrevious || []).filter(p => p.until > now && p.ip !== current(settings))
}

function validIp (ip) {
  if (typeof ip !== 'string' || !net.isIPv4(ip)) throw new Error('Enter an IPv4 address')
  return ip
}

function validDays (days) {
  const n = Number(days)
  if (!Number.isInteger(n) || n < 0 || n > MAX_GRACE_DAYS) throw new Error(`Grace period must be 0 to ${MAX_GRACE_DAYS} days`)
  return n
}

// Returns { from, to, until }; until is null when the old address is dropped at once.
function change (settings, ip, graceDays, now = Date.now()) {
  const to = validIp(ip)
  const days = validDays(graceDays)
  const from = current(settings)
  if (from === to) throw new Error('That is already the address in use')
  const until = from && days > 0 ? now + days * DAY : null
  const kept = previous(settings, now).filter(p => p.ip !== to && p.ip !== from)
  if (until) kept.push({ ip: from, until })
  settings.customerIp = to
  settings.customerIpPrevious = kept
  return { from, to, until }
}

// Lengthen or shorten an old address's grace, counted from now; 0 ends it.
function setGrace (settings, ip, graceDays, now = Date.now()) {
  const days = validDays(graceDays)
  const list = previous(settings, now)
  if (!list.some(p => p.ip === ip)) throw new Error('That address is not in a grace period')
  settings.customerIpPrevious = days === 0
    ? list.filter(p => p.ip !== ip)
    : list.map(p => p.ip === ip ? { ip, until: now + days * DAY } : p)
}

module.exports = { current, previous, change, setGrace, validIp, MAX_GRACE_DAYS }
