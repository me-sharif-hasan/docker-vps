'use strict'

const fs = require('fs')
const os = require('os')
const { settings, saveSettings } = require('../settings')
const { sessions } = require('../lib/session-store')
const persistedStore = require('../lib/persisted-lab-store')
const persistedLabs = require('../lib/persisted-lab-lifecycle')
const verifiedEntitlements = require('../lib/verified-entitlement-store')
const snapshotLog = require('../lib/snapshot-log')
const { getSuspiciousDevices } = require('../activity')
const { MB, LAB_STORAGE_MOUNT, CONTAINER_MEMORY_LIMIT } = require('../lib/constants')
const admins = require('../lib/platform/admins')
const github = require('../lib/platform/github-sso')
const { requireRole, authenticate } = require('../lib/platform/admin-guard')
const accounts = require('../lib/platform/accounts')
const instanceNames = require('../lib/platform/instance-names')
const plans = require('../lib/platform/plans')
const placement = require('../lib/hosts/placement')
const forwards = require('../lib/platform/forwards')
const domains = require('../lib/platform/domains')
const customerIp = require('../lib/platform/customer-ip')
const tickets = require('../lib/platform/tickets')
const notifications = require('../lib/platform/notifications')
const billing = require('../lib/platform/billing')
const abuseReports = require('../lib/platform/abuse-reports')
const audit = require('../lib/platform/audit')
const outbound = require('../lib/platform/outbound')
const health = require('../lib/platform/health')
const svc = require('../lib/platform/service')
const supportRoutes = require('./admin-support-routes')
const customerRoutes = require('./admin-customer-routes')

// Platform admin API: /api/admin/* routes added for the App Server product.
// Roles: viewer (read) < support < owner. Every change is audited under the
// admin's own name. See lib/platform/admin-guard.js for how callers prove who
// they are, and lib/admin-auth.js for the older routes in admin-routes.js.

const hostsStore = require('../lib/hosts/store')
// An API VM's id is its uuid; its owner is the API client, not an account.
const apiOwner = (uuid) => { const vm = require('../lib/api/vms').get(uuid); const c = vm && require('../lib/api/clients').get(vm.clientId); return c ? c.name : null }
const hostName = (id) => (!id || id === 'local' ? 'Master' : ((hostsStore.get(id) || {}).name || 'Removed host'))

module.exports = async function adminPlatformRoutes (app) {
  const ok = (data) => ({ success: true, data })
  const bad = (reply, err, code = 400) => reply.code(code).send({ success: false, error: err.message || String(err) })
  const viewer = { preHandler: requireRole('viewer') }
  const support = { preHandler: requireRole('support') }
  const owner = { preHandler: requireRole('owner') }
  const note = (request, action, target = null, meta = {}) => audit.record({ actor: { type: 'admin', id: request.admin.username }, action: `admin.${action}`, target, meta })

  // ── sign-in (A10) ────────────────────────────────────────────────────
  app.post('/api/admin/auth/login', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', required: ['username', 'password'], properties: { username: { type: 'string', maxLength: 64 }, password: { type: 'string', maxLength: 300 }, totp: { type: 'string', maxLength: 16 } } } }
  }, async (request, reply) => {
    try {
      const r = admins.login(request.body.username, request.body.password, request.body.totp)
      if (r.needsTotp) return ok({ needsTotp: true })
      audit.record({ actor: { type: 'admin', id: r.admin.username }, action: 'admin.login' })
      return ok({ token: r.token, admin: r.admin })
    } catch (err) {
      audit.record({ actor: { type: 'system', id: 'admin-login' }, action: 'admin.login_failed', meta: { username: String(request.body.username).slice(0, 64), ip: request.ip } })
      return reply.code(401).send({ success: false, error: err.message })
    }
  })

  // ── sign in with GitHub ──────────────────────────────────────────────
  // Only GitHub ids on ADMIN_GITHUB_IDS get in (lib/platform/github-sso.js).
  // The session token goes back in the URL fragment, which browsers never send
  // to a server or put in a Referer header; the panel reads it and clears it.
  const secureCookie = () => (github.callbackUrl().startsWith('https:') ? '; Secure' : '')
  const back = (reply, hash) => reply.header('Set-Cookie', `${github.COOKIE}=; Path=/api/admin/auth/github; Max-Age=0; HttpOnly; SameSite=Lax${secureCookie()}`).redirect(`/dashboard/#${hash}`)

  app.get('/api/admin/auth/github/config', async () => ok({ enabled: github.enabled() }))

  app.get('/api/admin/auth/github/start', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (!github.enabled()) return reply.code(404).send({ success: false, error: 'GitHub sign-in is not set up' })
    // The OAuth app has ONE callback host. Start on any other host (the panel is
    // served on more than one) and the nonce cookie would never reach the callback,
    // so hop to the canonical host first. The target is only ever PUBLIC_BASE_URL.
    const canonical = new URL(github.baseUrl()).host
    if (String(request.headers.host || '').toLowerCase() !== canonical) return reply.redirect(`${github.baseUrl()}/api/admin/auth/github/start`)
    const s = github.begin()
    return reply
      .header('Set-Cookie', `${github.COOKIE}=${s.nonce}; Path=/api/admin/auth/github; Max-Age=${s.cookieMaxAge}; HttpOnly; SameSite=Lax${secureCookie()}`)
      .header('Cache-Control', 'no-store')
      .redirect(s.url)
  })

  app.get('/api/admin/auth/github/callback', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (!github.enabled()) return reply.code(404).send({ success: false, error: 'GitHub sign-in is not set up' })
    const fail = (msg) => back(reply, 'sso_error=' + encodeURIComponent(msg))
    const q = request.query || {}
    if (q.error) return fail('GitHub sign-in was cancelled')
    try {
      const who = await github.complete({ code: q.code, state: q.state, cookieHeader: request.headers.cookie }, undefined, admins.roleForGithub)
      const r = admins.githubLogin(who)
      audit.record({ actor: { type: 'admin', id: r.admin.username }, action: 'admin.login', meta: { via: 'github', githubId: who.githubId } })
      return back(reply, 'sso=' + encodeURIComponent(r.token))
    } catch (err) {
      audit.record({ actor: { type: 'system', id: 'admin-login' }, action: 'admin.login_failed', meta: { via: 'github', ip: request.ip, reason: String(err.message).slice(0, 120) } })
      return fail(err.message)
    }
  })

  app.get('/api/admin/auth/me', viewer, async (request) => ok({ ...request.admin, adminsExist: admins.count() > 0 }))

  // First named owner: only possible while no named admin exists, and only
  // for whoever holds the legacy ADMIN_KEY.
  app.post('/api/admin/auth/bootstrap', {
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', required: ['username', 'password'], properties: { username: { type: 'string' }, password: { type: 'string' } } } }
  }, async (request, reply) => {
    const who = authenticate(request)
    if (!who || who.via !== 'key') return reply.code(401).send({ success: false, error: 'Unauthorized' })
    if (admins.count() > 0) return reply.code(409).send({ success: false, error: 'Named admins already exist' })
    try {
      const a = admins.create({ username: request.body.username, password: request.body.password, role: 'owner' })
      audit.record({ actor: { type: 'admin', id: 'admin-key' }, action: 'admin.bootstrap', target: a.username })
      return ok(a)
    } catch (err) { return bad(reply, err) }
  })

  app.post('/api/admin/auth/2fa/start', viewer, async (request, reply) => {
    if (request.admin.via !== 'session') return bad(reply, new Error('Sign in with your own account first'))
    try { return ok(admins.beginTotp(request.admin.adminId)) } catch (err) { return bad(reply, err) }
  })

  app.post('/api/admin/auth/2fa/confirm', { ...viewer, schema: { body: { type: 'object', required: ['code'], properties: { code: { type: 'string', maxLength: 16 } } } } }, async (request, reply) => {
    try { const a = admins.confirmTotp(request.admin.adminId, request.body.code); note(request, '2fa.enabled'); return ok(a) } catch (err) { return bad(reply, err) }
  })

  // fromEnv: also listed in ADMIN_GITHUB_IDS, so removing the record would not
  // revoke anything (it is recreated at the next sign-in). Disable it instead.
  const withOrigin = (a) => ({ ...a, fromEnv: !!a.githubId && github.allowlist().has(a.githubId) })
  app.get('/api/admin/admins', owner, async () => ok(admins.list().map(withOrigin)))

  // Add a person by GitHub username. The server looks up the permanent numeric
  // id; that id is what sign-in checks, so renaming the account later changes
  // nothing and nobody else can take over the name.
  app.post('/api/admin/admins/github', {
    ...owner,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', required: ['login'], properties: { login: { type: 'string', maxLength: 64 }, role: { type: 'string', maxLength: 16 } } } }
  }, async (request, reply) => {
    try {
      const u = await github.lookupUser(request.body.login)
      const a = admins.addGithub({ githubId: u.githubId, login: u.login, role: request.body.role || 'support' })
      note(request, 'admin.create', a.username, { role: a.role, via: 'github', githubId: u.githubId })
      return ok(withOrigin(a))
    } catch (err) { return bad(reply, err) }
  })
  app.post('/api/admin/admins', owner, async (request, reply) => {
    try { const a = admins.create(request.body || {}); note(request, 'admin.create', a.username, { role: a.role }); return ok(a) } catch (err) { return bad(reply, err) }
  })
  app.patch('/api/admin/admins/:adminId', owner, async (request, reply) => {
    try {
      if (request.admin.adminId === request.params.adminId && request.body && request.body.disabled) throw new Error('You cannot disable your own account')
      const a = admins.update(request.params.adminId, request.body || {}); note(request, 'admin.update', a.username, { role: a.role, disabled: a.disabled }); return ok(a) } catch (err) { return bad(reply, err) }
  })
  app.delete('/api/admin/admins/:adminId', owner, async (request, reply) => {
    try {
      if (request.admin.adminId === request.params.adminId) throw new Error('You cannot remove your own account')
      const target = admins.list().find(a => a.adminId === request.params.adminId)
      if (target && target.githubId && github.allowlist().has(target.githubId)) throw new Error('This GitHub account is listed in ADMIN_GITHUB_IDS on the server. Disable it here, or remove the id from the server setting first.')
      admins.remove(request.params.adminId); note(request, 'admin.remove', request.params.adminId); return ok({ removed: true }) } catch (err) { return bad(reply, err) }
  })

  // ── users (A1) ───────────────────────────────────────────────────────
  const userSummary = (a) => {
    const servers = svc.serversForAccount(a)
    return {
      accountId: a.accountId, email: a.email, emailVerified: a.emailVerified, status: a.status, createdAt: a.createdAt,
      deviceCount: a.deviceIds.length, serverCount: servers.length, hasPurchase: a.purchaseTokenHashes.length > 0,
      openTickets: tickets.forAccount(a.accountId).filter(t => t.status === 'open').length
    }
  }

  app.get('/api/admin/users', viewer, async (request) => {
    const q = String(request.query.q || '').trim().toLowerCase()
    let list = accounts.all()
    if (q) {
      list = list.filter(a =>
        a.accountId.startsWith(q) || (a.email && a.email.includes(q)) || a.deviceIds.some(d => d.toLowerCase().includes(q)) ||
        svc.serversForAccount(a).some(s => s.uuid.startsWith(q)))
    }
    return ok(list.sort((x, y) => y.createdAt - x.createdAt).slice(0, 100).map(userSummary))
  })

  app.get('/api/admin/users/:accountId', viewer, async (request, reply) => {
    const a = accounts.getById(request.params.accountId)
    if (!a) return reply.code(404).send({ success: false, error: 'Account not found' })
    const ledger = billing.ledger(verifiedEntitlements).filter(r => a.deviceIds.includes(r.deviceId))
    return ok({
      account: { ...accounts.publicView(a), deviceIds: a.deviceIds },
      servers: svc.serversForAccount(a).map(s => {
        const rec = persistedStore.findByUuid(s.uuid)
        return { ...s, state: rec ? rec.state : s.status, lastBackupAt: rec ? rec.lastBackupAt || null : null, backupCheck: persistedLabs.getBackupCheck(s.uuid) || null }
      }),
      purchases: ledger,
      tickets: tickets.forAccount(a.accountId).map(svc.ticketSummary),
      sessions: accounts.listSessions(a.accountId).length,
      activity: audit.forAccount(a.accountId, 50).map(e => ({ at: e.at, action: e.action, target: e.target }))
    })
  })

  app.post('/api/admin/users/:accountId/deletion/cancel', support, async (request, reply) => {
    try { accounts.cancelDeletion(request.params.accountId); note(request, 'user.deletion_cancelled', request.params.accountId); return ok({ cancelled: true }) } catch (err) { return bad(reply, err, 404) }
  })

  app.post('/api/admin/users/:accountId/sessions/revoke', support, async (request) => {
    const n = accounts.revokeAllSessions(request.params.accountId)
    note(request, 'user.sessions_revoked', request.params.accountId, { count: n })
    return ok({ revoked: n })
  })

  // ── fleet (A2) ───────────────────────────────────────────────────────
  app.get('/api/admin/fleet', viewer, async () => {
    const saved = persistedStore.all().map(r => {
      const acc = accounts.findByDevice(r.deviceId)
      return {
        uuid: r.uuid, kind: 'server', hostId: r.hostId || 'local', hostName: hostName(r.hostId), state: r.state, sshPort: r.sshPort, createdAt: r.createdAt, accountId: acc ? acc.accountId : null,
        name: instanceNames.nameFor(r.uuid), email: acc?.email || null, deviceId: r.deviceId,
        owner: r.deviceId.startsWith('api-') ? apiOwner(r.uuid) : null, limits: r.limits || null, lastBackupAt: r.lastBackupAt || null, lastBackupError: r.lastBackupError || null,
        backupCheck: persistedLabs.getBackupCheck(r.uuid) || null, suspendedAt: r.suspendedAt || null
      }
    })
    const labs = [...sessions.values()].map(s => ({ uuid: s.uuid, kind: 'lab', hostId: s.hostId || 'local', hostName: hostName(s.hostId), state: s.expiresAt > Date.now() ? 'running' : 'expired', sshPort: s.sshPort, createdAt: s.createdAt, expiresAt: s.expiresAt }))
    return ok({ servers: saved, labs })
  })

  const serverAction = (name, fn, rest = support) => app.post(`/api/admin/fleet/:uuid/${name}`, rest, async (request, reply) => {
    try {
      const r = await fn(request.params.uuid, request)
      note(request, `server.${name}`, request.params.uuid)
      return ok(r === undefined ? { done: true } : r)
    } catch (err) {
      request.log.error(err)
      return bad(reply, err, /not found/i.test(err.message) ? 404 : 400)
    }
  })
  serverAction('suspend', async (uuid, req) => { const r = await persistedLabs.suspendServer(uuid, req.admin.username); return { state: r.state } })
  serverAction('unsuspend', async (uuid) => { const r = persistedLabs.unsuspendServer(uuid); return { state: r.state } })
  serverAction('resume', async (uuid) => { await persistedLabs.adminResumeLab(uuid); return { done: true } })
  // Power controls for outages. Same lifecycle calls the owner's panel uses; the
  // lock stops two actions racing on one server.
  serverAction('restart', async (uuid) => { await persistedLabs.restartServer(uuid); return { done: 'restarted' } })
  serverAction('start', async (uuid) => { await persistedLabs.startServer(uuid); return { done: 'started' } })
  serverAction('stop', async (uuid) => {
    await persistedLabs.withServerLock(uuid, () => persistedLabs.stopPersistedLab(uuid))
    return { done: 'stopped' }
  })
  serverAction('backup', async (uuid) => { const r = await persistedLabs.backupNow(uuid); return { key: r.key, sizeBytes: r.sizeBytes } })
  serverAction('recreate', async (uuid) => { const r = await persistedLabs.recreateServer(uuid); return { rebuilt: r.rebuilt, backupKey: r.backupKey } })
  serverAction('verify-backup', async (uuid) => persistedLabs.verifyBackup(uuid))

  // A paid plan is only saved if some machine could actually run it.
  function assertHostable (plan) {
    if (plan.kind === 'lab' || plan.active === false) return
    const need = { cpuCores: Number(plan.cpuCores), memoryMb: Number(plan.memoryMb) }
    if (!(need.cpuCores > 0 && need.memoryMb > 0) || placement.anyHostFits(need)) return
    throw new Error(`No machine can run a server with ${need.cpuCores} CPU and ${need.memoryMb} MB. Add or switch on a bigger host first.`)
  }

  // ── plans (A3) ───────────────────────────────────────────────────────
  app.get('/api/admin/plans', viewer, async () => ok(plans.list()))
  app.post('/api/admin/plans', owner, async (request, reply) => {
    try { assertHostable(request.body || {}); const p = plans.create(request.body || {}); note(request, 'plan.create', p.planId); return ok(p) } catch (err) { return bad(reply, err) }
  })
  app.patch('/api/admin/plans/:planId', owner, async (request, reply) => {
    try {
      const current = plans.get(request.params.planId)
      if (current) assertHostable({ ...current, ...request.body })
      const p = plans.update(request.params.planId, request.body || {}); note(request, 'plan.update', p.planId, request.body); return ok(p) } catch (err) { return bad(reply, err) }
  })
  app.delete('/api/admin/plans/:planId', owner, async (request, reply) => {
    try { plans.remove(request.params.planId); note(request, 'plan.remove', request.params.planId); return ok({ removed: true }) } catch (err) { return bad(reply, err) }
  })

  // ── billing (A4) ─────────────────────────────────────────────────────
  app.get('/api/admin/billing/ledger', viewer, async () => ok(billing.ledger(verifiedEntitlements)))
  app.get('/api/admin/billing/grants', viewer, async () => ok(billing.list()))
  app.post('/api/admin/billing/grants', owner, async (request, reply) => {
    try {
      const g = billing.createGrant(request.body || {}, request.admin.username)
      const r = billing.reconcile(settings); if (r.added.length || r.removed.length) saveSettings()
      note(request, 'grant.create', g.deviceId, { days: request.body.days, reason: g.reason })
      return ok(g)
    } catch (err) { return bad(reply, err) }
  })
  app.post('/api/admin/billing/grants/:grantId/revoke', owner, async (request, reply) => {
    try {
      const g = billing.revoke(request.params.grantId)
      const r = billing.reconcile(settings); if (r.added.length || r.removed.length) saveSettings()
      note(request, 'grant.revoke', g.deviceId)
      return ok(g)
    } catch (err) { return bad(reply, err, 404) }
  })

  // ── capacity (A5) ────────────────────────────────────────────────────
  const gbOf = (s) => parseFloat(String(s || '')) || 0
  app.get('/api/admin/capacity', viewer, async () => {
    const records = persistedStore.all().filter(r => r.state !== 'deleted')
    const running = records.filter(r => r.state === 'running')
    const runningLabs = [...sessions.values()].filter(s => s.expiresAt > Date.now())
    const defaultMb = Math.round(CONTAINER_MEMORY_LIMIT / MB)
    const allocatedMb = running.reduce((n, r) => n + ((r.limits && r.limits.memoryMb) || defaultMb), 0) + runningLabs.length * defaultMb
    const hostMb = Math.round(os.totalmem() / MB)
    let disk = null
    try {
      const st = fs.statfsSync(fs.existsSync(LAB_STORAGE_MOUNT) ? LAB_STORAGE_MOUNT : '/')
      disk = { totalGb: +(st.blocks * st.bsize / 1e9).toFixed(1), freeGb: +(st.bavail * st.bsize / 1e9).toFixed(1) }
    } catch { /* not available on this platform */ }
    const allocatedDiskGb = records.reduce((n, r) => n + (r.limits ? gbOf(r.limits.disk) : 2), 0)
    return ok({
      hostMemoryMb: hostMb, allocatedMemoryMb: allocatedMb, memoryOversell: +(allocatedMb / hostMb).toFixed(2),
      disk, allocatedDiskGb, diskOversell: disk ? +(allocatedDiskGb / disk.totalGb).toFixed(2) : null,
      savedServers: records.length, runningSaved: running.length, stoppedSaved: records.filter(r => r.state === 'stopped').length, suspended: records.filter(r => r.state === 'suspended').length,
      runningLabs: runningLabs.length,
      maxServers: settings.maxServers, salesPaused: settings.salesPaused, maintenanceMode: settings.maintenanceMode,
      note: 'Memory shown is what is ALLOCATED (limits), not what is in use right now.'
    })
  })

  // ── backups (A6) ─────────────────────────────────────────────────────
  app.get('/api/admin/backups', viewer, async () => {
    const dayAgo = Date.now() - 86_400_000
    const failures24h = snapshotLog.getRecent(2000).filter(e => e.status === 'failure' && e.timestamp > dayAgo)
    const staleMs = settings.backupIntervalHours * 3600e3 * 2
    const rows = persistedStore.all().filter(r => r.state !== 'deleted').map(r => ({
      uuid: r.uuid, state: r.state, lastBackupAt: r.lastBackupAt || null, lastBackupSizeBytes: r.lastBackupSizeBytes || null,
      lastBackupError: r.lastBackupError || null, check: persistedLabs.getBackupCheck(r.uuid) || null,
      status: r.lastBackupError ? 'failing' : !r.lastBackupAt ? 'never' : (Date.now() - r.lastBackupAt > staleMs ? 'stale' : 'ok')
    }))
    return ok({ rows, failures24h: failures24h.length, recentFailures: failures24h.slice(0, 20).map(e => ({ uuid: e.uuid, error: e.error, at: e.timestamp })), intervalHours: settings.backupIntervalHours, retention: settings.backupRetention, verifyEnabled: settings.backupVerifyEnabled })
  })

  // ── abuse (A7) ───────────────────────────────────────────────────────
  app.get('/api/admin/abuse', viewer, async () => ok({
    suspiciousDevices: getSuspiciousDevices(),
    reports: abuseReports.list(),
    udpRequests: forwards.listApprovals('requested')
  }))
  app.post('/api/admin/abuse/reports/:reportId/resolve', support, async (request, reply) => {
    try { const r = abuseReports.resolve(request.params.reportId, request.admin.username, request.body && request.body.note); note(request, 'abuse.resolve', r.reportId); return ok(r) } catch (err) { return bad(reply, err, 404) }
  })

  app.get('/api/admin/udp', viewer, async () => ok({ open: !!settings.udpRequestsOpen, requests: forwards.listApprovals() }))
  app.post('/api/admin/udp/:uuid/decision', support, async (request, reply) => {
    try {
      const { decision, note: why } = request.body || {}
      const a = forwards.decideUdp(request.params.uuid, decision, request.admin.username, why || null)
      note(request, `udp.${decision}`, request.params.uuid)
      return ok(a)
    } catch (err) { return bad(reply, err) }
  })
  app.post('/api/admin/udp/:uuid/revoke', owner, async (request, reply) => {
    const a = forwards.revokeUdp(request.params.uuid, request.admin.username, (request.body && request.body.note) || null)
    if (!a) return reply.code(404).send({ success: false, error: 'No UDP record for that server' })
    note(request, 'udp.revoke', request.params.uuid)
    return ok(a)
  })

  // ── domains (A8) ─────────────────────────────────────────────────────
  // ── extra addresses: list, pause/resume, take down ───────────────────
  app.get('/api/admin/subdomains', viewer, async () => ok({
    items: require('../lib/platform/subdomains').all().map(s => ({ name: s.name, host: s.domain ? s.name : (settings.sitesDomain ? `${s.name}.${settings.sitesDomain}` : null), own: !!s.domain, waiting: !!s.domain && !s.verified, uuid: s.uuid, port: s.port, mode: s.mode, suspended: !!s.suspended, createdAt: s.createdAt }))
  }))
  app.post('/api/admin/subdomains/:name/suspend', support, async (request, reply) => {
    try {
      const on = !(request.body && request.body.suspended === false)
      require('../lib/platform/subdomains').setSuspended(request.params.name, on)
      note(request, on ? 'subdomain.suspend' : 'subdomain.resume', request.params.name)
      return ok({ name: request.params.name, suspended: on })
    } catch (err) { return reply.code(err.statusCode || 400).send({ success: false, error: err.message }) }
  })
  app.delete('/api/admin/subdomains/:name', support, async (request, reply) => {
    const subs = require('../lib/platform/subdomains')
    const entry = subs.holder(String(request.params.name).toLowerCase())
    if (!entry) return reply.code(404).send({ success: false, error: 'Address not found' })
    subs.remove(entry.uuid, entry.name)
    note(request, 'subdomain.takedown', entry.name)
    return ok({ removed: true })
  })

  app.get('/api/admin/domains', viewer, async () => ok({
    domains: domains.listAll().map(d => ({ domainId: d.domainId, hostname: d.hostname, uuid: d.uuid, verified: d.verified, routed: d.routed, lastCheckAt: d.lastCheckAt, blocked: domains.isBlocked(d.hostname, settings) })),
    blocked: settings.blockedDomains
  }))
  app.post('/api/admin/domains/block', owner, async (request, reply) => {
    try {
      const name = domains.normalizeHostname(request.body && request.body.domain)
      if (!settings.blockedDomains.includes(name)) { settings.blockedDomains.push(name); saveSettings() }
      note(request, 'domain.block', name)
      return ok({ blocked: settings.blockedDomains })
    } catch (err) { return bad(reply, err) }
  })
  app.post('/api/admin/domains/unblock', owner, async (request) => {
    const name = String((request.body && request.body.domain) || '').toLowerCase()
    settings.blockedDomains = settings.blockedDomains.filter(d => d !== name); saveSettings()
    note(request, 'domain.unblock', name)
    return ok({ blocked: settings.blockedDomains })
  })
  app.delete('/api/admin/domains/:domainId', support, async (request, reply) => {
    const d = domains.get(request.params.domainId)
    if (!d) return reply.code(404).send({ success: false, error: 'Domain not found' })
    require('../lib/platform/subdomains').removeUnder(d.uuid, d.hostname)
    domains.remove(d.uuid, d.domainId)
    note(request, 'domain.takedown', d.hostname)
    return ok({ removed: true })
  })

  // ── operations (A9) ──────────────────────────────────────────────────
  app.get('/api/admin/ops', viewer, async () => ok({
    switches: { maintenanceMode: settings.maintenanceMode, salesPaused: settings.salesPaused, maxServers: settings.maxServers, ramOversell: settings.ramOversell, applyPlanLimits: settings.applyPlanLimits, portForwardingEnforced: settings.portForwardingEnforced, domainRoutingEnabled: settings.domainRoutingEnabled, udpRequestsOpen: settings.udpRequestsOpen, accountDeletionSweepEnabled: settings.accountDeletionSweepEnabled, backupVerifyEnabled: settings.backupVerifyEnabled },
    config: { sitesDomain: settings.sitesDomain, panelDomain: settings.panelDomain, publicIp: settings.publicIp, forwardPortStart: settings.forwardPortStart, forwardPortEnd: settings.forwardPortEnd, backupIntervalHours: settings.backupIntervalHours, backupRetention: settings.backupRetention, accountDeletionDelayDays: settings.accountDeletionDelayDays, maxDomainsPerServer: settings.maxDomainsPerServer, requireDeviceHeader: settings.requireDeviceHeader, webSignupEnabled: settings.webSignupEnabled },
    announcements: notifications.allAnnouncements(),
    customerIp: { current: customerIp.current(settings), configured: settings.customerIp, previous: customerIp.previous(settings) },
    health: health.getHealth(),
    alertsConfigured: outbound.alertsConfigured(), mailConfigured: outbound.mailConfigured()
  }))

  const BOOLS = ['maintenanceMode', 'salesPaused', 'applyPlanLimits', 'portForwardingEnforced', 'domainRoutingEnabled', 'udpRequestsOpen', 'accountDeletionSweepEnabled', 'backupVerifyEnabled', 'requireDeviceHeader', 'webSignupEnabled']
  const NUMS = { forwardPortStart: [1024, 65535], forwardPortEnd: [1024, 65535], backupIntervalHours: [1, 720], backupRetention: [1, 50], accountDeletionDelayDays: [1, 90], maxDomainsPerServer: [1, 50] }
  const STRS = { sitesDomain: /^$|^[a-z0-9.-]{3,200}$/, panelDomain: /^$|^[a-z0-9.-]{3,200}$/, publicIp: /^$|^[0-9a-fA-F:.]{3,45}$/ }
  app.post('/api/admin/ops/settings', owner, async (request, reply) => {
    const body = request.body || {}
    const changes = {}
    try {
      for (const k of BOOLS) if (k in body) { if (typeof body[k] !== 'boolean') throw new Error(`${k} must be true or false`); changes[k] = body[k] }
      if ('ramOversell' in body) {
        if (typeof body.ramOversell !== 'number' || !(body.ramOversell >= 1 && body.ramOversell <= 10)) throw new Error('ramOversell must be a number from 1 to 10')
        changes.ramOversell = body.ramOversell
      }
      if ('maxServers' in body) {
        if (body.maxServers !== null && (!Number.isInteger(body.maxServers) || body.maxServers < 1)) throw new Error('maxServers must be a whole number or null')
        changes.maxServers = body.maxServers
      }
      for (const [k, [min, max]] of Object.entries(NUMS)) if (k in body) { const n = Number(body[k]); if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${k} must be between ${min} and ${max}`); changes[k] = n }
      for (const [k, re] of Object.entries(STRS)) if (k in body) { if (typeof body[k] !== 'string' || !re.test(body[k])) throw new Error(`${k} is not valid`); changes[k] = body[k] }
      // These two switches tell users a feature is live. Refuse them until the
      // operator has declared (via env) that the host layer really exists,
      // so a click can never make the panel lie.
      const HOST_LAYER = { portForwardingEnforced: 'HOST_LAYER_PORTS', domainRoutingEnabled: 'HOST_LAYER_DOMAINS' }
      for (const [k, envName] of Object.entries(HOST_LAYER)) {
        if (changes[k] === true && process.env[envName] !== '1') throw new Error(`Cannot turn this on: no host layer is installed (set ${envName}=1 once it is)`)
      }
      const start = changes.forwardPortStart ?? settings.forwardPortStart; const end = changes.forwardPortEnd ?? settings.forwardPortEnd
      if (start > end) throw new Error('The port range start must not be above the end')
    } catch (err) { return bad(reply, err) }
    Object.assign(settings, changes); saveSettings()
    note(request, 'settings.update', null, changes)
    return ok({ applied: changes })
  })

  // The address customers put in their own A record. The old one is kept for
  // the grace period, and the people affected can be told in the same step.
  app.post('/api/admin/ops/customer-ip', owner, async (request, reply) => {
    const { ip, graceDays = 30, notify = false } = request.body || {}
    try {
      const moved = customerIp.change(settings, ip, graceDays)
      saveSettings()
      if (notify && moved.from) {
        const when = moved.until ? ` before ${new Date(moved.until).toISOString().slice(0, 10)}` : ' now'
        notifications.announce({
          title: 'Update your domain DNS record',
          body: `Our address is changing. In your domain's DNS, change the A record from ${moved.from} to ${moved.to}${when}.`,
          level: 'urgent', audience: 'domains', expiresAt: moved.until
        }, request.admin.username)
      }
      note(request, 'customer-ip.change', null, moved)
      return ok(moved)
    } catch (err) { return bad(reply, err) }
  })
  app.post('/api/admin/ops/customer-ip/grace', owner, async (request, reply) => {
    const { ip, graceDays } = request.body || {}
    try {
      customerIp.setGrace(settings, ip, graceDays)
      saveSettings()
      note(request, 'customer-ip.grace', null, { ip, graceDays })
      return ok({ previous: customerIp.previous(settings) })
    } catch (err) { return bad(reply, err) }
  })

  app.get('/api/admin/ops/notice-targets', support, async () => ok({ targets: notifications.targets() }))
  app.post('/api/admin/ops/announcements', support, async (request, reply) => {
    try { const a = notifications.announce(request.body || {}, request.admin.username); note(request, 'announcement.create', a.id); return ok(a) } catch (err) { return bad(reply, err) }
  })
  app.delete('/api/admin/ops/announcements/:id', support, async (request) => {
    notifications.removeAnnouncement(request.params.id); note(request, 'announcement.remove', request.params.id)
    return ok({ removed: true })
  })
  app.post('/api/admin/ops/test-alert', owner, async (request) => {
    const r = await outbound.alert({ title: 'ServerKit Labs test alert', message: `Sent by ${request.admin.username}`, level: 'info' })
    note(request, 'alert.test', null, r)
    return ok(r)
  })

  // ── audit (A10) ──────────────────────────────────────────────────────
  app.get('/api/admin/audit', viewer, async (request) => {
    const limit = Math.min(Number(request.query.limit) || 200, 1000)
    const q = String(request.query.q || '').toLowerCase()
    return ok(audit.recent(limit, q ? (e) => `${e.action} ${e.target} ${e.actor.id}`.toLowerCase().includes(q) : null))
  })
  app.get('/api/admin/audit/verify', viewer, async () => ok(audit.verifyChain()))

  // ── support desk (A1) ────────────────────────────────────────────────
  supportRoutes(app, { viewer, support, ok, bad, note })
  customerRoutes(app, { viewer, owner, ok, bad, note })
}
