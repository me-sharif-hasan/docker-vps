'use strict'

const crypto = require('crypto')
const { settings } = require('../settings')
const persistedStore = require('../lib/persisted-lab-store')
const { sessions } = require('../lib/session-store')
const notifications = require('../lib/platform/notifications')
const abuseReports = require('../lib/platform/abuse-reports')
const domains = require('../lib/platform/domains')
const audit = require('../lib/platform/audit')

// Unauthenticated platform routes.
module.exports = async function publicPlatformRoutes (app) {
  // Status page (U10): is the service accepting new servers, anything announced.
  app.get('/api/public/status', async () => ({
    success: true,
    data: {
      ok: !settings.maintenanceMode,
      maintenance: !!settings.maintenanceMode,
      announcements: notifications.activeAnnouncements().map(a => ({ title: a.title, body: a.body, level: a.level }))
    }
  }))

  // Abuse reports (A7): anyone may report a hosted site.
  app.post('/api/public/abuse-report', {
    config: { rateLimit: { max: 5, timeWindow: '1 hour' } },
    schema: { body: { type: 'object', required: ['target', 'details'], properties: { target: { type: 'string', maxLength: 300 }, details: { type: 'string', maxLength: 3000 }, contact: { type: 'string', maxLength: 200 } } } }
  }, async (request, reply) => {
    try {
      const r = abuseReports.submit(request.body)
      audit.record({ actor: { type: 'system', id: 'public' }, action: 'abuse.reported', target: r.reportId })
      return { success: true, data: { received: true } }
    } catch (err) {
      return reply.code(400).send({ success: false, error: err.message })
    }
  })

  // Caddy "ask" endpoint (on-demand TLS): 200 only for a verified, unblocked
  // custom domain of a server that still exists. DISABLED unless
  // INTERNAL_SECRET is set, and the secret must be passed as ?secret=, so a
  // request that merely reaches this app through a local reverse proxy
  // cannot use it.
  app.get('/internal/caddy/ask', async (request, reply) => {
    const expected = process.env.INTERNAL_SECRET
    if (!expected) return reply.code(404).send()
    const given = String(request.query.secret || '')
    const a = Buffer.from(given); const b = Buffer.from(expected)
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return reply.code(404).send()

    const exists = (uuid) => !!persistedStore.findByUuid(uuid) || sessions.has(uuid)
    return domains.mayIssueCertificate(request.query.domain, settings, exists)
      ? reply.code(200).send('ok')
      : reply.code(404).send()
  })
}
