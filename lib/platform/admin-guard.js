'use strict'

const crypto = require('crypto')
const admins = require('./admins')

// Admin authentication for the platform routes.
//
//  * Named admin session: Authorization: Bearer <token from /api/admin/auth/login>
//  * Legacy shared key: x-admin-key header equal to ADMIN_KEY. Counts as
//    "owner". Switched off by DISABLE_ADMIN_KEY=1.
//
// Unlike the older checkAdminKey (which is OPEN when ADMIN_KEY is unset),
// this guard fails CLOSED: no key configured means the key path never works.

function safeEqual (a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b))
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

function authenticate (request) {
  const auth = request.headers.authorization
  if (auth && auth.startsWith('Bearer ')) {
    try { return { ...admins.verifyToken(auth.slice(7)), via: 'session' } } catch { /* fall through to the key */ }
  }
  const key = request.headers['x-admin-key']
  if (key && process.env.ADMIN_KEY && !process.env.DISABLE_ADMIN_KEY && safeEqual(key, process.env.ADMIN_KEY)) {
    return { adminId: 'legacy-key', username: 'admin-key', role: 'owner', via: 'key' }
  }
  return null
}

// preHandler factory: require at least [minRole].
function requireRole (minRole) {
  return async function (request, reply) {
    const admin = authenticate(request)
    if (!admin) return reply.code(401).send({ success: false, error: 'Unauthorized' })
    if (!admins.hasRole(admin, minRole)) return reply.code(403).send({ success: false, error: 'Your role cannot do this' })
    request.admin = admin
  }
}

module.exports = { authenticate, requireRole }
