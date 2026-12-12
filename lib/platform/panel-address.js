'use strict'

// Where people open the web panel. The app talks to the API on one domain and
// has the panel's address built in; setting "Panel domain" overrides it, so a
// blocked address is replaced with no app update.

const { settings } = require('../../settings')

// A real domain name: not an IP address, not localhost.
const DOMAIN = /^([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/

const hostOf = (request) => String(request.headers.host || '').split(':')[0].toLowerCase()

// Null while nothing is configured: the app then uses its built-in address.
function panelUrl () {
  return DOMAIN.test(settings.panelDomain) ? `https://${settings.panelDomain}/panel/` : null
}

// A panel page asked for on another of our names moves to the panel domain.
// Only pages: the API keeps answering where the app calls it, and someone
// reaching a new machine by its IP address is left where they are.
function redirectFor (request) {
  const target = settings.panelDomain
  if (!target || request.method !== 'GET') return null
  if (!/^\/panel(\/)?(\?|$)/.test(request.url)) return null
  const host = hostOf(request)
  if (host === target || !DOMAIN.test(host)) return null
  const query = request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : ''
  return `https://${target}/panel/${query}`
}

module.exports = { panelUrl, redirectFor }
