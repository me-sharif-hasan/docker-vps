'use strict'

const { settings, saveSettings } = require('../settings')
const { requireRole } = require('../lib/platform/admin-guard')
const accounts = require('../lib/platform/accounts')
const audit = require('../lib/platform/audit')
const outbound = require('../lib/platform/outbound')
const store = require('../lib/platform/databases/store')
const bans = require('../lib/platform/databases/bans')
const databases = require('../lib/platform/databases/service')

// Admin: every database, its connections, bans and the configuration.

const NUMBERS = {
  databaseWarnMb: [1, 10240], databaseReadOnlyMb: [1, 10240], databaseBlockMb: [1, 20480], databaseConnections: [1, 50],
  databaseBuilderMb: [10, 102400], databaseBuilderConnections: [1, 100], maxDatabases: [1, 5000], maxBuilderDatabases: [1, 1000],
  maxDatabasesPerIp: [1, 100], databaseGraceDays: [1, 90], databaseIdleWarnDays: [1, 365], databaseIdleBlockDays: [2, 365],
  databaseIdleDeleteDays: [3, 365], databaseDumpMaxMb: [1, 25]
}
const HOST = /^$|^[a-z0-9.-]{3,200}$/

function changes (body) {
  const out = {}
  if ('databasesEnabled' in body) {
    if (typeof body.databasesEnabled !== 'boolean') throw new Error('databasesEnabled must be true or false')
    out.databasesEnabled = body.databasesEnabled
  }
  if ('databaseHost' in body) {
    if (typeof body.databaseHost !== 'string' || !HOST.test(body.databaseHost)) throw new Error('databaseHost is not valid')
    out.databaseHost = body.databaseHost
  }
  for (const [key, [min, max]] of Object.entries(NUMBERS)) {
    if (!(key in body)) continue
    const n = Number(body[key])
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} must be a whole number from ${min} to ${max}`)
    out[key] = n
  }
  const next = { ...settings, ...out }
  if (!(next.databaseWarnMb <= next.databaseReadOnlyMb && next.databaseReadOnlyMb <= next.databaseBlockMb)) throw new Error('Free sizes must go warn, read-only, block')
  if (!(next.databaseIdleWarnDays < next.databaseIdleBlockDays && next.databaseIdleBlockDays < next.databaseIdleDeleteDays)) throw new Error('Unused days must go warn, block, delete')
  return out
}

const config = () => Object.fromEntries(['databasesEnabled', 'databaseHost', ...Object.keys(NUMBERS)].map((k) => [k, settings[k]]))
const emailOf = (accountId) => (accounts.getById(accountId) || {}).email || null

module.exports = async function adminDatabaseRoutes (app) {
  const viewer = { preHandler: requireRole('viewer') }
  const support = { preHandler: requireRole('support') }
  const owner = { preHandler: requireRole('owner') }
  const ok = (data) => ({ success: true, data })
  const view = (r) => ({ ...databases.view(r), accountId: r.accountId, email: emailOf(r.accountId), ip: r.ip, banned: bans.isBanned(r.accountId) })
  const note = (request, action, target = null, meta = {}) => audit.record({ actor: { type: 'admin', id: request.admin.username }, action: `admin.database.${action}`, target, meta })
  const failed = (request, reply, err, code = 502) => {
    request.log.error(err)
    return reply.code(code).send({ success: false, error: err.message })
  }

  app.get('/api/admin/databases', viewer, async (request) => {
    const items = store.all().map(view)
    let server = null
    let connections = []
    try {
      if (store.size() || databases.isAvailable()) {
        server = await databases.running().server()
        connections = await databases.running().connections()
      }
    } catch (err) { request.log.warn({ err }, 'database server unreachable') }
    return ok({
      available: databases.isAvailable(),
      mailConfigured: outbound.mailConfigured(),
      server,
      stats: {
        total: items.length,
        free: items.filter((d) => d.tier === 'free').length,
        builder: items.filter((d) => d.tier === 'builder').length,
        blocked: items.filter((d) => d.state !== 'active').length,
        usedBytes: items.reduce((sum, d) => sum + d.usedBytes, 0)
      },
      items: items.map((d) => ({ ...d, connections: connections.filter((c) => c.database === d.id) })),
      bans: bans.list().map((b) => ({ ...b, email: emailOf(b.accountId) })),
      config: config()
    })
  })

  app.post('/api/admin/databases/config', owner, async (request, reply) => {
    let next
    try { next = changes(request.body || {}) } catch (err) { return reply.code(400).send({ success: false, error: err.message }) }
    Object.assign(settings, next)
    saveSettings()
    note(request, 'config', null, next)
    return ok(config())
  })

  const action = (method, path, guard, name, run) => app[method](path, guard, async (request, reply) => {
    const record = store.get(request.params.id)
    if (!record) return reply.code(404).send({ success: false, error: 'Database not found' })
    try { await run(record, request) } catch (err) { return failed(request, reply, err) }
    note(request, name, record.id)
    return ok({ id: record.id })
  })

  action('post', '/api/admin/databases/:id/suspend', support, 'suspend', (r) => databases.setSuspended(r, true))
  action('post', '/api/admin/databases/:id/resume', support, 'resume', (r) => databases.setSuspended(r, false))
  action('delete', '/api/admin/databases/:id', owner, 'delete', (r) => databases.destroy(r))
  action('delete', '/api/admin/databases/:id/connections/:pid', support, 'close_connection',
    (r, request) => databases.running().terminate(r.id, Number(request.params.pid)))

  // Bans the owner from databases; [everywhere] also blocks their devices and
  // address from labs, [remove] deletes the data.
  action('post', '/api/admin/databases/:id/ban', owner, 'ban', async (r, request) => {
    const { reason, everywhere = false, remove = false } = request.body || {}
    bans.add(r.accountId, reason)
    if (everywhere) bans.blockEverywhere(databases.devicesOf(r.accountId, r.deviceIds), [r.ip])
    for (const record of store.filter((x) => x.accountId === r.accountId)) {
      if (remove) await databases.destroy(record)
      else await databases.setSuspended(record, true)
    }
  })

  app.delete('/api/admin/databases/bans/:accountId', owner, async (request, reply) => {
    const { accountId } = request.params
    bans.remove(accountId)
    try {
      for (const record of store.filter((r) => r.accountId === accountId)) await databases.setSuspended(record, false)
    } catch (err) { return failed(request, reply, err) }
    note(request, 'unban', accountId)
    return ok({ accountId })
  })
}
