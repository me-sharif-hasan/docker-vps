'use strict'

require('./lib/load-env').loadEnv()

const path = require('path')
const Fastify = require('fastify')
const cors = require('@fastify/cors')
const rateLimit = require('@fastify/rate-limit')
const fastifyStatic = require('@fastify/static')
const { verifyLabsJwt } = require('./auth')
const { startBackgroundReconciliation } = require('./container-manager')
const publicRoutes = require('./routes/public-routes')
const authRoutes = require('./routes/auth-routes')
const labsRoutes = require('./routes/labs-routes')
const entitlementRoutes = require('./routes/entitlement-routes')
const adminRoutes = require('./routes/admin-routes')
const panelRoutes = require('./routes/panel-routes')
const adminPlatformRoutes = require('./routes/admin-platform-routes')
const publicPlatformRoutes = require('./routes/public-platform-routes')
const adminHostsRoutes = require('./routes/admin-hosts-routes')
const adminDeviceRoutes = require('./routes/admin-device-routes')
const appServerRoutes = require('./routes/app-server-routes')
const panelCredentialRoutes = require('./routes/panel-credential-routes')

const app = Fastify({
  // Trust X-Forwarded-For / X-Real-IP only when the connecting socket is
  // the local nginx (127.0.0.1/::1) - i.e. only on requests that actually
  // came through the reverse proxy. Without a scoped list here, trustProxy
  // would either (a) left unset: always see nginx's loopback IP as
  // request.ip, breaking the debug-whitelist IP check entirely, or
  // (b) set to `true`: trust the header unconditionally, letting anyone
  // who reaches the app directly (e.g. its bound port before/without a
  // firewall rule) spoof X-Forwarded-For to impersonate a whitelisted IP.
  trustProxy: ['127.0.0.1', '::1'],
  logger: {
    transport: {
      target: 'pino-pretty',
      options: { colorize: true }
    }
  }
})

app.register(cors, { origin: true })

// Bodyless DELETE/POST that still declare JSON must not 400 - see the module.
require('./lib/empty-json-body').register(app)

// Admin panel (admin-panel/, built with `npm run build` there) - static
// files only. The data underneath is still fully gated: every /api/admin/*
// route checks the x-admin-key header itself (lib/admin-auth.js), the SPA
// just asks for that key on its sign-in screen and stores it client-side.
app.register(fastifyStatic, {
  root: path.join(__dirname, 'admin-panel', 'dist'),
  prefix: '/dashboard/'
})
app.get('/dashboard', (request, reply) => reply.redirect('/dashboard/'))

// No framing of the dashboards by other sites, no content-type guessing, and
// HTTPS only from now on. Not includeSubDomains: users' sites live on those.
app.addHook('onRequest', async (_request, reply) => {
  reply.header('X-Frame-Options', 'SAMEORIGIN')
  reply.header('Content-Security-Policy', "frame-ancestors 'self'")
  reply.header('X-Content-Type-Options', 'nosniff')
  reply.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  reply.header('Strict-Transport-Security', 'max-age=15552000')
})

// Temporary (302), so changing the panel domain takes effect at once.
const panelAddress = require('./lib/platform/panel-address')
app.addHook('onRequest', async (request, reply) => {
  const to = panelAddress.redirectFor(request)
  if (to) return reply.redirect(to, 302)
})

// User panel (user-panel/, built with `npm run build` there). Same idea as
// the admin panel: static files only, data gated by /api/panel/* session
// tokens (routes/panel-routes.js). decorateReply: false because
// @fastify/static is registered twice.
app.register(fastifyStatic, {
  root: path.join(__dirname, 'user-panel', 'dist'),
  prefix: '/panel/',
  decorateReply: false
})
app.get('/panel', (request, reply) => reply.redirect('/panel/'))

// Global default - generous, just stops naive flooding. /labs/provision
// gets a much tighter per-route override since that's the one endpoint
// that actually costs resources (spins up a container).
app.register(rateLimit, { max: 60, timeWindow: '1 minute' })

// ─────────────────────────────────────────────
// JWT bearer guard on all /labs/* routes
//
// IMPORTANT: this checks request.routeOptions.url (the matched route
// PATTERN, resolved by Fastify's router after it already decoded the path)
// rather than request.url (the raw, still-percent-encoded path string).
// A prefix check against the raw url (`request.url.startsWith('/labs/')`)
// is bypassable: a path like /%6cabs/provision does not start with
// "/labs/" as a raw string, so the old check let it through, but Fastify's
// router still decodes and dispatches it to the /labs/provision handler
// unauthenticated. Matching on the resolved route closes that gap because
// it reflects what actually got dispatched, not the attacker-controlled
// raw string.
// ─────────────────────────────────────────────
app.addHook('onRequest', async (request, reply) => {
  const routeUrl = request.routeOptions && request.routeOptions.url
  if (!routeUrl || !routeUrl.startsWith('/labs')) return

  const authHeader = request.headers.authorization
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return reply.code(401).send({ success: false, error: 'Missing Bearer token' })
  }

  try {
    request.jwtPayload = verifyLabsJwt(authHeader.slice(7))
  } catch {
    return reply.code(401).send({ success: false, error: 'Invalid or expired token' })
  }
})

app.register(publicRoutes)
app.register(require('./routes/landing-routes'))
app.register(authRoutes)
app.register(labsRoutes)
app.register(entitlementRoutes)
app.register(adminRoutes)
app.register(panelRoutes)
app.register(adminPlatformRoutes)
app.register(require('./routes/dr-routes'))
app.register(require('./routes/api-v1-routes'))
app.register(require('./routes/admin-api-routes'))
app.register(publicPlatformRoutes)
app.register(adminHostsRoutes)
app.register(adminDeviceRoutes)
app.register(appServerRoutes)
app.register(panelCredentialRoutes)
app.register(require('./routes/database-routes'))
app.register(require('./routes/admin-database-routes'))
app.register(require('./routes/panel-database-routes'))

// Start server
const start = async () => {
  try {
    const port = Number(process.env.PORT) || 3000
    const host = process.env.BIND_HOST || '0.0.0.0'
    await app.listen({ port, host })
    app.log.info(`ServerKit Labs API running on ${host}:${port}`)
    // Registered BEFORE background reconciliation: boot-time resumes should
    // re-apply the owner's extra SSH keys too.
    const persistedLabs = require('./lib/persisted-lab-lifecycle')
    require('./lib/platform/key-sync').register(persistedLabs)
    startBackgroundReconciliation()
    // Charges API VMs per second and stops them when their client is out of credits.
    require('./lib/api/vms').startMeter()
    if (process.env.SNI_ROUTER !== 'off') require('./lib/sni-router').start()
    if (process.env.EDGE_PROXY !== 'off') { require('./lib/lab-net').start(); require('./lib/edge-proxy').start() }
    // Host health: every two minutes once any extra machine exists or the
    // switch is on. A slow or dead host never blocks the others.
    const hostHealth = require('./lib/hosts/health')
    const hostsStore = require('./lib/hosts/store')
    const checkHosts = () => { if (hostsStore.all().length || require('./settings').settings.hostsEnabled) hostHealth.checkAll().catch(err => app.log.error(err)) }
    setTimeout(checkHosts, 20 * 1000).unref()
    setInterval(checkHosts, 2 * 60 * 1000).unref()
    require('./lib/platform/watch').start()
    require('./lib/platform/databases/sweep').start()
    require('./lib/platform/databases/backup').start()
    require('./lib/platform/sweeps').start(15 * 60 * 1000, {
      deleteSaved: (uuid) => persistedLabs.forceDeletePersistedLab(uuid),
      deleteLab: (uuid) => require('./container-manager').destroyContainer(uuid)
    })
  } catch (err) {
    app.log.error(err)
    process.exit(1)
  }
}

start()
