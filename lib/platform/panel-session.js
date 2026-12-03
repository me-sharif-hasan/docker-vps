'use strict'

const accounts = require('./accounts')
const audit = require('./audit')
const panelAuth = require('../panel-auth')

const SESSION_SECONDS = 12 * 3600

function startSession (request, account, deviceId) {
  const session = accounts.createSession(account.accountId, deviceId, { ip: request.ip, userAgent: request.headers['user-agent'] })
  audit.record({ actor: { type: 'user', id: account.accountId }, accountId: account.accountId, action: 'signin', meta: { sid: session.sessionId } })
  return { token: panelAuth.signPanelToken({ deviceId, accountId: account.accountId, sid: session.sessionId }), expiresIn: SESSION_SECONDS }
}

// The one place that decides whether a proven identity still owes a 2FA code,
// so no sign-in method can skip it.
function completeSignIn (request, account, deviceId) {
  if (account.totp.enabled) {
    return { needsTotp: true, challenge: panelAuth.signChallenge({ deviceId, accountId: account.accountId }) }
  }
  return startSession(request, account, deviceId)
}

module.exports = { startSession, completeSignIn }
