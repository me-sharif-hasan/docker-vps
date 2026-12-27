'use strict'

const databases = require('../lib/platform/databases/service')
const svc = require('../lib/platform/service')
const { tierOf } = require('../lib/platform/databases/tiers')
const { answer, DB_ID, limit } = require('./database-reply')

// The app's database screens. Under /labs/*, so the bearer guard applies.

const deviceId = { type: 'string', minLength: 1, maxLength: 128 }
const idToken = { type: 'string', minLength: 1, maxLength: 4096 }
const id = { type: 'string', pattern: DB_ID }
const body = (required = {}, optional = { idToken }) => ({
  body: { type: 'object', required: ['deviceId', ...Object.keys(required)], properties: { deviceId, ...required, ...optional } }
})

module.exports = async function databaseRoutes (app) {
  const route = (path, max, schema, run) => app.post(path, { config: limit(max), schema }, answer(run))
  const owner = (r) => databases.appOwner(r.body.deviceId, r.body.idToken)
  const listing = async (r) => {
    const who = await owner(r)
    return { available: databases.isAvailable(), tier: tierOf(who.accountId, [who.deviceId]), items: databases.list(who), connectedEmail: databases.connectedEmail(r.body.deviceId) }
  }

  route('/labs/databases', 30, body(), listing)
  route('/labs/databases/create', 3, body({}, { idToken, acceptTerms: { type: 'boolean' } }), (r) => databases.createFromApp({
    ...r.body, ip: r.ip, purchaseToken: svc.purchaseTokenFor(r.body.deviceId)
  }))
  route('/labs/databases/password', 5, body({ id }), async (r) => databases.resetPassword(await owner(r), r.body.id))
  route('/labs/databases/app-login', 10, body({ id }), async (r) => databases.appLogin(await owner(r), r.body.id))
  route('/labs/databases/disconnect', 5, body(), async (r) => {
    databases.disconnect(r.body.deviceId)
    return listing(r)
  })
  route('/labs/databases/restore', 5, body({ id }), async (r) => databases.restore(await owner(r), r.body.id))
  route('/labs/databases/backup', 3, body({ id }), async (r) => {
    await databases.emailBackup(await owner(r), r.body.id)
    return { sent: true }
  })
  route('/labs/databases/delete', 5, body({ id }), async (r) => {
    await databases.remove(await owner(r), r.body.id)
    return listing(r)
  })
}
