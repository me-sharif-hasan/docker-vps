'use strict'

const { settings } = require('../settings')
const { getDeviceCountries } = require('../activity')
const { checkAdminKey } = require('../lib/admin-auth')
const { authenticate, requireRole } = require('../lib/platform/admin-guard')
const persistedStore = require('../lib/persisted-lab-store')
const persistedLabs = require('../lib/persisted-lab-lifecycle')
const { moveDevice } = require('../lib/platform/device-move')
const audit = require('../lib/platform/audit')

// Helpers for the admin's device lists and the debug IP whitelist.

module.exports = async function adminDeviceRoutes (app) {
  const ok = (data) => ({ success: true, data })

  // Used by both the original admin pages (shared key) and the role-based ones.
  const anyAdmin = {
    preHandler: async (request, reply) => {
      if (authenticate(request)) return
      if (checkAdminKey(request, reply) === false) return reply
    }
  }

  // Country only: addresses stay on the owner's Activity page.
  app.get('/api/admin/devices', anyAdmin, async () => ok(getDeviceCountries()))

  // The caller's address exactly as the debug whitelist check will see it.
  app.get('/api/admin/my-ip', anyAdmin, async (request) => {
    const viaCloudflare = request.headers['cf-connecting-ip'] || null
    // If Cloudflare names a different visitor, request.ip is a Cloudflare edge
    // shared with strangers: whitelisting it would open the bypass to them.
    const hidden = !!viaCloudflare && viaCloudflare !== request.ip
    return ok({
      ip: request.ip,
      realIp: viaCloudflare,
      hidden,
      whitelisted: settings.debugWhitelistIps.includes(request.ip),
      bypassOn: !!settings.skipDebugPackages
    })
  })

  app.post('/api/admin/devices/move', {
    preHandler: requireRole('owner'),
    schema: { body: { type: 'object', required: ['from', 'to'], properties: { from: { type: 'string', maxLength: 128 }, to: { type: 'string', maxLength: 128 } } } }
  }, async (request, reply) => {
    const from = request.body.from.trim()
    const to = request.body.to.trim()
    try {
      const record = persistedStore.get(from)
      const run = async () => moveDevice(from, to)
      // Never re-own a server in the middle of a backup, restore or delete.
      const moved = record ? await persistedLabs.withServerLock(record.uuid, run) : await run()
      audit.record({ actor: { type: 'admin', id: request.admin.username }, action: 'admin.device.move', target: to, meta: { from, moved } })
      return ok({ moved })
    } catch (err) {
      return reply.code(err.statusCode || 409).send({ success: false, error: err.message })
    }
  })
}
