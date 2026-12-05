'use strict'

const accounts = require('../lib/platform/accounts')
const tickets = require('../lib/platform/tickets')
const notifications = require('../lib/platform/notifications')
const audit = require('../lib/platform/audit')
const svc = require('../lib/platform/service')
const support_ = require('../lib/platform/support')
const webConsole = require('../lib/platform/web-console')
const { terminalRoutes, bySession } = require('./panel-console-routes')

// Support desk, registered inside the platform admin routes.
//
// Whatever support does to an owner's server is written to the owner's own
// activity list, and they are told. A terminal is only possible while the
// owner has allowed it on the ticket.

module.exports = function supportRoutes (app, { viewer, support, ok, bad, note }) {
  const body = (properties, required = []) => ({ schema: { body: { type: 'object', required, properties } } })
  const text = (maxLength) => ({ type: 'string', maxLength })

  const row = (t) => {
    const account = accounts.getById(t.accountId)
    return {
      ...svc.ticketSummary(t), accountId: t.accountId, email: account ? account.email || null : null,
      priority: t.priority || 'normal', assignee: t.assignee || null, needsReply: tickets.needsReply(t), supportAccessUntil: tickets.accessUntil(t)
    }
  }
  const detail = (t) => ({ ...row(t), messages: t.messages.map(m => ({ from: m.from, body: m.body, at: m.at, adminId: m.adminId || null })), notes: t.notes || [] })

  function context (accountId) {
    const a = accounts.getById(accountId)
    if (!a) return { customer: null, servers: [], activity: [] }
    const plan = svc.planForAccount(a)
    return {
      customer: {
        accountId: a.accountId, email: a.email || null, status: a.status, createdAt: a.createdAt, devices: a.deviceIds.length,
        hasPurchase: a.purchaseTokenHashes.length > 0, plan: plan ? plan.name : null,
        otherTickets: tickets.forAccount(accountId).length
      },
      servers: svc.serversForAccount(a).map(({ deviceId, ...s }) => s),
      activity: audit.forAccount(accountId, 30).map(e => ({ at: e.at, action: e.action, target: e.target }))
    }
  }

  function ticketOr404 (request, reply) {
    const t = tickets.get(request.params.ticketId)
    if (!t) reply.code(404).send({ success: false, error: 'Ticket not found' })
    return t
  }

  // The server a request is about: only ever one of the ticket owner's.
  function serverOr404 (t, uuid, reply) {
    const a = accounts.getById(t.accountId)
    const server = a && uuid ? svc.ownedServer(a, uuid) : null
    if (!server) reply.code(404).send({ success: false, error: 'That server is not one of this account\'s' })
    return server
  }

  const toOwner = (request, t, action, target, meta = {}) => audit.record({ actor: { type: 'admin', id: request.admin.username }, accountId: t.accountId, action: `support.${action}`, target, meta: { ticketId: t.ticketId, ...meta } })
  const tell = (t, title) => notifications.add(t.accountId, { type: 'ticket_reply', title, body: t.subject, dedupeKey: `tk-${t.ticketId}-${title}-${Date.now()}` })

  app.get('/api/admin/tickets', viewer, async (request) => ok(tickets.all(request.query.status || null).map(row)))

  app.get('/api/admin/tickets/:ticketId', viewer, async (request, reply) => {
    const t = ticketOr404(request, reply); if (!t) return
    return ok({ ...detail(t), ...context(t.accountId) })
  })

  app.post('/api/admin/users/:accountId/tickets', { ...support, ...body({ subject: text(140), body: text(4200), uuid: { type: ['string', 'null'] } }, ['subject', 'body']) }, async (request, reply) => {
    const a = accounts.getById(request.params.accountId)
    if (!a) return reply.code(404).send({ success: false, error: 'Account not found' })
    const uuid = request.body.uuid || null
    if (uuid && !svc.ownedServer(a, uuid)) return reply.code(404).send({ success: false, error: 'That server is not one of this account\'s' })
    try {
      const t = tickets.openBySupport(a.accountId, { ...request.body, uuid }, request.admin.username)
      note(request, 'ticket.start', t.ticketId)
      tell(t, 'Support sent you a message')
      return ok(detail(t))
    } catch (err) { return bad(reply, err) }
  })

  app.post('/api/admin/tickets/:ticketId/reply', support, async (request, reply) => {
    try {
      let t = tickets.reply(request.params.ticketId, 'admin', request.body && request.body.body, request.admin.username)
      if (!t.assignee) t = tickets.triage(t.ticketId, { assignee: request.admin.username })
      note(request, 'ticket.reply', t.ticketId)
      notifications.add(t.accountId, { type: 'ticket_reply', title: 'Support replied to your ticket', body: t.subject, dedupeKey: `tr-${t.ticketId}-${t.messages.length}` })
      return ok(detail(t))
    } catch (err) { return bad(reply, err) }
  })

  app.post('/api/admin/tickets/:ticketId/status', support, async (request, reply) => {
    try {
      const t = tickets.setStatus(request.params.ticketId, request.body && request.body.status)
      note(request, 'ticket.status', t.ticketId, { status: t.status })
      webConsole.sweep()
      return ok(detail(t))
    } catch (err) { return bad(reply, err) }
  })

  app.post('/api/admin/tickets/:ticketId/triage', { ...support, ...body({ priority: text(10), assignee: { type: ['string', 'null'], maxLength: 64 } }) }, async (request, reply) => {
    try {
      const t = tickets.triage(request.params.ticketId, request.body)
      note(request, 'ticket.triage', t.ticketId, request.body)
      return ok(detail(t))
    } catch (err) { return bad(reply, err) }
  })

  app.post('/api/admin/tickets/:ticketId/notes', { ...support, ...body({ body: text(4200) }, ['body']) }, async (request, reply) => {
    try {
      const t = tickets.addNote(request.params.ticketId, request.body.body, request.admin.username)
      note(request, 'ticket.note', t.ticketId)
      return ok(detail(t))
    } catch (err) { return bad(reply, err) }
  })

  app.post('/api/admin/tickets/:ticketId/diagnose', { ...support, ...body({ uuid: text(64) }, ['uuid']) }, async (request, reply) => {
    const t = ticketOr404(request, reply); if (!t) return
    const server = serverOr404(t, request.body.uuid, reply); if (!server) return
    try {
      const r = await support_.diagnose(server)
      note(request, 'support.diagnose', server.uuid, { ticketId: t.ticketId })
      return ok(r)
    } catch (err) { request.log.error(err); return bad(reply, new Error('The check could not be run'), 502) }
  })

  app.post('/api/admin/tickets/:ticketId/fix', { ...support, ...body({ uuid: text(64), action: text(20) }, ['uuid', 'action']) }, async (request, reply) => {
    const t = ticketOr404(request, reply); if (!t) return
    const server = serverOr404(t, request.body.uuid, reply); if (!server) return
    try {
      const label = await support_.fix(server.uuid, request.body.action)
      note(request, `support.${request.body.action}`, server.uuid, { ticketId: t.ticketId })
      toOwner(request, t, request.body.action, server.uuid)
      tell(t, `Support ${label}`)
      return ok({ done: label })
    } catch (err) { request.log.error(err); return bad(reply, err) }
  })

  // ── terminal, with the owner's permission ──
  const consoleOwner = (request) => `admin:${request.admin.username}`
  const guard = (max) => ({ ...support, config: { rateLimit: { max, timeWindow: '1 minute', keyGenerator: bySession } } })

  app.post('/api/admin/tickets/:ticketId/console', { ...guard(12), ...body({ cols: { type: 'integer' }, rows: { type: 'integer' } }) }, async (request, reply) => {
    const t = ticketOr404(request, reply); if (!t) return
    if (!tickets.accessUntil(t)) return reply.code(403).send({ success: false, error: 'The owner has not allowed a support terminal on this ticket' })
    const server = serverOr404(t, t.uuid, reply); if (!server) return
    if (server.status !== 'running') return reply.code(400).send({ success: false, error: 'Start the server first' })
    const who = consoleOwner(request)
    const openedAt = Date.now()
    try {
      const r = await webConsole.open({
        uuid: server.uuid, accountId: who, sid: who, cols: request.body.cols, rows: request.body.rows,
        stillAllowed: () => {
          const current = tickets.get(t.ticketId)
          const a = accounts.getById(t.accountId)
          return !!(current && tickets.accessUntil(current) && current.uuid === server.uuid && a && svc.ownedServer(a, server.uuid)?.status === 'running')
        },
        onClose: () => toOwner(request, t, 'console_closed', server.uuid, { seconds: Math.round((Date.now() - openedAt) / 1000) })
      })
      note(request, 'support.console', server.uuid, { ticketId: t.ticketId })
      toOwner(request, t, 'console_opened', server.uuid)
      tell(t, 'Support opened a terminal on your server')
      return ok(r)
    } catch (err) {
      if (!(err instanceof webConsole.ConsoleError)) { request.log.error(err); return bad(reply, new Error('The console could not be opened'), 503) }
      return bad(reply, err, 503)
    }
  })

  function consoleOr404 (request, reply) {
    const who = consoleOwner(request)
    webConsole.sweep() // permission is checked again before anything passes
    const c = webConsole.find(request.params.consoleId, who, who)
    if (!c) reply.code(404).send({ success: false, error: 'This console is closed' })
    return c
  }
  terminalRoutes(app, '/api/admin/console', { guard, consoleOr404, ok })
}
