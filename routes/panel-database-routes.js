'use strict'

const databases = require('../lib/platform/databases/service')
const audit = require('../lib/platform/audit')
const { refusal } = require('../lib/platform/reason')
const { requireSession } = require('../lib/platform/require-panel-session')
const { tierOf, BUILDER } = require('../lib/platform/databases/tiers')
const { answer, DB_ID, limit } = require('./database-reply')

// The web panel's Database page. Part of Builder; free users use the app.

const params = { type: 'object', properties: { id: { type: 'string', pattern: DB_ID }, pid: { type: 'integer' } } }

module.exports = async function panelDatabaseRoutes (app) {
  const owner = (r) => ({ accountId: r.account.accountId })
  // A lapsed Builder keeps the page while the grace days run.
  const isBuilder = (r) => tierOf(r.account.accountId) === BUILDER || databases.list(owner(r)).some((d) => d.tier === BUILDER)

  const route = (method, path, max, run, { open = false, schema = { params } } = {}) =>
    app[method](path, { preHandler: requireSession, config: limit(max), schema }, answer(async (r) => {
      if (!open && !isBuilder(r)) throw refusal('database_builder_only', 'The web database page is part of the Builder plan', { statusCode: 403 })
      return run(r)
    }))
  const note = (r, action, target) => audit.record({ actor: { type: 'user', id: r.account.accountId }, accountId: r.account.accountId, action: `database.${action}`, target })

  route('get', '/api/panel/databases', 60, (r) => ({
    eligible: isBuilder(r),
    available: databases.isAvailable(),
    hasEmail: !!r.account.emailVerified,
    items: isBuilder(r) ? databases.list(owner(r)) : []
  }), { open: true })

  route('post', '/api/panel/databases', 3, async (r) => {
    const made = await databases.createFor(r.account, { ip: r.ip, acceptTerms: r.body.acceptTerms })
    note(r, 'create', made.id)
    return made
  }, { schema: { body: { type: 'object', required: ['acceptTerms'], properties: { acceptTerms: { type: 'boolean' } } } } })

  route('get', '/api/panel/databases/:id/connections', 60, (r) => databases.connections(owner(r), r.params.id))
  route('delete', '/api/panel/databases/:id/connections/:pid', 30, async (r) => {
    const closed = await databases.closeConnection(owner(r), r.params.id, r.params.pid)
    note(r, 'close_connection', r.params.id)
    return { closed }
  })
  route('post', '/api/panel/databases/:id/password', 5, async (r) => {
    const out = await databases.resetPassword(owner(r), r.params.id)
    note(r, 'reset_password', r.params.id)
    return out
  })
  route('post', '/api/panel/databases/:id/restore', 5, (r) => databases.restore(owner(r), r.params.id))
  route('post', '/api/panel/databases/:id/backup', 3, async (r) => {
    await databases.emailBackup(owner(r), r.params.id)
    note(r, 'backup', r.params.id)
    return { sent: true }
  })
  route('delete', '/api/panel/databases/:id', 5, async (r) => {
    await databases.remove(owner(r), r.params.id)
    note(r, 'delete', r.params.id)
    return { removed: true }
  })
}
