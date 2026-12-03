'use strict'

// Admin switches that stop NEW servers being created without touching ones
// that already exist (A5 "stop sales when full", A9 maintenance mode).
// The error text deliberately contains "Maximum concurrent" because the
// existing /labs/provision route already maps that to HTTP 503, which the
// shipped app already handles - no app change needed.

function assertAcceptingNew (settings, kind, currentServerCount = 0) {
  if (settings.maintenanceMode) {
    throw new Error('Maximum concurrent capacity reached: the service is in maintenance, try again later')
  }
  if (kind === 'server') {
    if (settings.salesPaused) throw new Error('Maximum concurrent capacity reached: new servers are paused right now')
    if (settings.maxServers != null && currentServerCount >= settings.maxServers) {
      throw new Error('Maximum concurrent capacity reached: all server slots are in use')
    }
  }
}

module.exports = { assertAcceptingNew }
