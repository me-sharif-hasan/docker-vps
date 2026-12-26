'use strict'

const accounts = require('./accounts')
const panelAuth = require('../panel-auth')

// preHandler for every /api/panel/* route that needs a signed-in user.
async function requireSession (request, reply) {
  const header = request.headers.authorization
  if (!header || !header.startsWith('Bearer ')) return reply.code(401).send({ success: false, error: 'Sign in required' })
  try {
    const p = panelAuth.verifyPanelToken(header.slice(7))
    const account = accounts.getById(p.accountId)
    if (!account || !accounts.sessionActive(p.sid)) throw new Error('revoked')
    request.account = account
    request.sid = p.sid
    accounts.touchSession(p.sid)
  } catch {
    return reply.code(401).send({ success: false, error: 'Session expired, sign in again' })
  }
}

module.exports = { requireSession }
