'use strict'

const crypto = require('crypto')
const webConsole = require('../lib/platform/web-console')

// Web console API, registered inside the user panel routes so it shares the
// panel session guard.
//
//   POST   /api/panel/servers/:uuid/console   open a terminal on my running server
//   GET    /api/panel/console/:id/stream      its output, as server-sent events
//   POST   /api/panel/console/:id/input       keystrokes
//   POST   /api/panel/console/:id/resize
//   DELETE /api/panel/console/:id
//
// Plain HTTPS on purpose: it works through the existing proxy and CDN with no
// WebSocket upgrade to configure.

const HEARTBEAT_MS = 15000

module.exports = function consoleRoutes (app, { requireSession, serverOr404, ownedServer, sessionActive, fail, ok, note, bySession }) {
  const guard = (max) => ({ preHandler: requireSession, config: { rateLimit: { max, timeWindow: '1 minute', keyGenerator: bySession } } })
  const body = (properties, required = []) => ({ schema: { body: { type: 'object', required, properties } } })
  const size = { cols: { type: 'integer' }, rows: { type: 'integer' } }

  function consoleOr404 (request, reply) {
    const c = webConsole.find(request.params.consoleId, request.account.accountId, request.sid)
    if (!c) reply.code(404).send({ success: false, error: 'This console is closed' })
    return c
  }

  app.post('/api/panel/servers/:uuid/console', { ...guard(12), ...body(size) }, async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    if (server.status !== 'running') return reply.code(400).send({ success: false, error: 'Start the server first' })
    const { account, sid } = request
    const openedAt = Date.now()
    try {
      const r = await webConsole.open({
        uuid: server.uuid, accountId: account.accountId, sid, cols: request.body.cols, rows: request.body.rows,
        stillAllowed: () => sessionActive(sid) && ownedServer(account, server.uuid)?.status === 'running',
        onClose: () => note(request, 'console.close', server.uuid, { seconds: Math.round((Date.now() - openedAt) / 1000) })
      })
      note(request, 'console.open', server.uuid)
      return ok(r)
    } catch (err) {
      if (!(err instanceof webConsole.ConsoleError)) return fail(reply, err, 'The console could not be opened.', 503)
      if (err.cause) request.log.warn({ uuid: server.uuid, reason: err.cause.message }, 'web console connect failed')
      return reply.code(503).send({ success: false, error: err.message })
    }
  })

  terminalRoutes(app, '/api/panel/console', { guard, consoleOr404, ok })
}

// Output, input, resize and close for an open console. find(request, reply)
// decides who may touch it.
function terminalRoutes (app, base, { guard, consoleOr404, ok }) {
  const body = (properties, required = []) => ({ schema: { body: { type: 'object', required, properties } } })
  const size = { cols: { type: 'integer' }, rows: { type: 'integer' } }

  app.get(`${base}/:consoleId/stream`, guard(30), async (request, reply) => {
    const c = consoleOr404(request, reply); if (!c) return
    reply.hijack()
    const res = reply.raw
    res.writeHead(200, {
      ...reply.getHeaders(),
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      'X-Accel-Buffering': 'no' // the proxy must pass each event on at once
    })
    const send = (message) => res.write(`data: ${JSON.stringify(message)}\n\n`)
    const link = webConsole.attach(c, {
      output: (chunk) => send({ o: chunk.toString('base64') }),
      end: (reason) => { send({ end: reason }); res.end() }
    })
    const beat = setInterval(() => res.write(': still here\n\n'), HEARTBEAT_MS)
    res.on('drain', link.drained)
    res.on('close', () => { clearInterval(beat); link.detach() })
    res.flushHeaders()
  })

  app.post(`${base}/:consoleId/input`, { ...guard(1500), ...body({ data: { type: 'string', maxLength: 16384 } }, ['data']) }, async (request, reply) => {
    const c = consoleOr404(request, reply); if (!c) return
    webConsole.write(c, request.body.data)
    return ok({})
  })

  app.post(`${base}/:consoleId/resize`, { ...guard(120), ...body(size, ['cols', 'rows']) }, async (request, reply) => {
    const c = consoleOr404(request, reply); if (!c) return
    webConsole.resize(c, request.body)
    return ok({})
  })

  app.delete(`${base}/:consoleId`, guard(30), async (request, reply) => {
    const c = consoleOr404(request, reply); if (!c) return
    webConsole.close(c.consoleId, 'Closed.')
    return ok({ closed: true })
  })
}

// Behind a CDN many people share one address, so console and usage limits are
// counted per panel session instead.
module.exports.terminalRoutes = terminalRoutes
module.exports.bySession = (request) => {
  const header = request.headers.authorization || request.headers['x-admin-key']
  return header ? crypto.createHash('sha256').update(header).digest('base64') : request.ip
}
