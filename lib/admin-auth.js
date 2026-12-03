'use strict'

const crypto = require('crypto')

// Guard for the original /api/admin/* routes and the /dashboard SPA.
//
// Passes when ANY of these holds:
//   * a named admin with the owner role sends Authorization: Bearer <session>
//     (see lib/platform/admins.js) - lets the admin panel use named logins
//     without rewriting every old route;
//   * the x-admin-key header (or ?key=) equals ADMIN_KEY, unless
//     DISABLE_ADMIN_KEY is set;
//   * ADMIN_KEY is not set at all and DISABLE_ADMIN_KEY is not set: OPEN.
//     That last case is the original "dev mode" and is kept so deploying this
//     change cannot lock the current admin out; lib/platform/health.js
//     reports it as critical. New platform routes do not have this hole
//     (lib/platform/admin-guard.js fails closed).
//
// Returns undefined when allowed. When it denies it has already sent the 401
// and returns false; callers do `if (checkAdminKey(request, reply) === false) return`.

function safeEqual (a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b))
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

function namedOwner (request) {
  const auth = request.headers.authorization
  if (!auth || !auth.startsWith('Bearer ')) return false
  try {
    const admins = require('./platform/admins')
    return admins.hasRole(admins.verifyToken(auth.slice(7)), 'owner')
  } catch { return false }
}

function checkAdminKey (request, reply) {
  if (namedOwner(request)) return

  const deny = () => {
    reply.code(401).send({ success: false, error: 'Unauthorized' })
    return false
  }

  if (process.env.DISABLE_ADMIN_KEY) return deny()
  const adminKey = process.env.ADMIN_KEY
  if (!adminKey) return // no key set -> open (dev mode)
  const provided = request.headers['x-admin-key'] || request.query.key
  if (!provided || !safeEqual(provided, adminKey)) return deny()
}

module.exports = { checkAdminKey }
