'use strict'

const { settings } = require('../settings')
const persistedLabs = require('../lib/persisted-lab-lifecycle')
const { destroyContainer } = require('../container-manager')
const snapshotStore = require('../lib/snapshot-store')
const { isValidUuid } = require('../validate')
const panelAuth = require('../lib/panel-auth')
const { deviceOwnsUuid } = require('../lib/panel-servers')
const accounts = require('../lib/platform/accounts')
const plans = require('../lib/platform/plans')
const forwards = require('../lib/platform/forwards')
const domains = require('../lib/platform/domains')
const subdomains = require('../lib/platform/subdomains')
const accessRules = require('../lib/platform/access-rules')
const sshKeys = require('../lib/platform/ssh-keys')
const notifications = require('../lib/platform/notifications')
const { panelUrl } = require('../lib/platform/panel-address')
const tickets = require('../lib/platform/tickets')
const audit = require('../lib/platform/audit')
const outbound = require('../lib/platform/outbound')
const keySync = require('../lib/platform/key-sync')
const serverUsage = require('../lib/platform/server-usage')
const webConsole = require('../lib/platform/web-console')
const consoleRoutes = require('./panel-console-routes')
const orderRoutes = require('./panel-order-routes')
const svc = require('../lib/platform/service')
const { startSession } = require('../lib/platform/panel-session')

// User panel API (user-panel/ SPA, served at /panel/).
//
//   POST /labs/panel/pairing-code   app -> one-time code (existing /labs JWT guard)
//   POST /api/panel/signin ...      code -> panel session (+ optional 2FA step)
//   everything else under /api/panel/* needs a live panel session
//
// Rules every route follows:
//  * scoped to the signed-in ACCOUNT; a uuid that is not one of its servers
//    answers 404, never 403, so uuids cannot be probed;
//  * responses never contain SSH private keys and never name the runtime
//    underneath (errors from the container layer are replaced, see fail());
//  * every state change writes an audit entry the user can see.

const WORDING_LEAK = /podman|docker|container|sudo|labrunner|xfs|ENOENT|EACCES|spawn|stdout|exited \d+/i

// Our own error messages are written for users and pass through; anything
// that looks like it came from the runtime is replaced.
function userMessage (err, fallback) {
  const msg = err && err.message ? String(err.message) : ''
  return msg && !WORDING_LEAK.test(msg) ? msg : fallback
}

module.exports = async function panelRoutes (app) {
  function fail (reply, err, fallback = 'Something went wrong. Nothing was changed.', code = 400) {
    if (!err || !err.message || WORDING_LEAK.test(err.message)) {
      reply.log.error(err)
      return reply.code(500).send({ success: false, error: fallback })
    }
    return reply.code(code).send({ success: false, error: userMessage(err, fallback) })
  }
  const ok = (data) => ({ success: true, data })
  const notFound = (reply, what = 'Server') => reply.code(404).send({ success: false, error: `${what} not found` })

  const note = (request, action, target = null, meta = {}) => audit.record({
    actor: { type: 'user', id: request.account.accountId }, accountId: request.account.accountId, action, target, meta
  })

  // ── pairing + sign-in ────────────────────────────────────────────────
  app.post('/labs/panel/pairing-code', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', required: ['uuid', 'deviceId'], properties: { uuid: { type: 'string' }, deviceId: { type: 'string', maxLength: 128 } } } }
  }, async (request, reply) => {
    const { uuid, deviceId } = request.body
    if (!isValidUuid(uuid) || !deviceOwnsUuid(deviceId, uuid, svc.serverDeps())) return notFound(reply)
    const { code, expiresAt } = panelAuth.createPairingCode(deviceId)
    return ok({ code, expiresAt, panelUrl: panelUrl(request) })
  })

  app.post('/api/panel/signin', {
    // 8 characters from a 31-letter alphabet, 5 minute life, single use:
    // this limit is what makes guessing a live code impractical.
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', required: ['code'], properties: { code: { type: 'string', maxLength: 32 } } } }
  }, async (request, reply) => {
    const redeemed = panelAuth.redeemPairingCode(request.body.code)
    if (!redeemed) return reply.code(401).send({ success: false, error: 'Code is wrong or has expired' })
    const account = accounts.ensureForDevice(redeemed.deviceId, svc.purchaseTokenFor(redeemed.deviceId))
    if (account.totp.enabled) {
      return ok({ needsTotp: true, challenge: panelAuth.signChallenge({ deviceId: redeemed.deviceId, accountId: account.accountId }) })
    }
    return ok(startSession(request, account, redeemed.deviceId))
  })

  app.post('/api/panel/signin/totp', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', required: ['challenge', 'code'], properties: { challenge: { type: 'string', maxLength: 2000 }, code: { type: 'string', maxLength: 16 } } } }
  }, async (request, reply) => {
    let payload
    try { payload = panelAuth.verifyChallenge(request.body.challenge) } catch { return reply.code(401).send({ success: false, error: 'Start again with a new code from the app' }) }
    const account = accounts.getById(payload.accountId)
    if (!account || !accounts.checkTotp(account.accountId, request.body.code)) {
      return reply.code(401).send({ success: false, error: 'Wrong code' })
    }
    return ok(startSession(request, account, payload.deviceId))
  })

  // ── session guard for everything below ───────────────────────────────
  async function requireSession (request, reply) {
    const header = request.headers.authorization
    if (!header || !header.startsWith('Bearer ')) return reply.code(401).send({ success: false, error: 'Sign in required' })
    try {
      const p = panelAuth.verifyPanelToken(header.slice(7))
      const account = accounts.getById(p.accountId)
      if (!account || !accounts.sessionActive(p.sid)) throw new Error('revoked')
      request.account = account
      request.sid = p.sid
      accounts.touchSession(p.sid)
    } catch {
      return reply.code(401).send({ success: false, error: 'Session expired, sign in again' })
    }
  }
  const guard = { preHandler: requireSession }
  const limited = (max, extra = {}) => ({ preHandler: requireSession, config: { rateLimit: { max, timeWindow: '1 minute' } }, ...extra })

  function serverOr404 (request, reply) {
    const server = svc.ownedServer(request.account, request.params.uuid)
    if (!server) { notFound(reply); return null }
    return server
  }
  const savedOnly = (reply, server) => {
    if (server.kind !== 'server') { reply.code(400).send({ success: false, error: 'This is only available for saved servers, not free labs' }); return false }
    return true
  }

  // ── overview ─────────────────────────────────────────────────────────
  app.get('/api/panel/me', guard, async (request) => {
    const { account } = request
    const plan = svc.planForAccount(account)
    return ok({
      account: accounts.publicView(account),
      plan: svc.planView(plan),
      servers: svc.serversForAccount(account).map(({ deviceId, ...s }) => s),
      announcements: notifications.noticesFor({
        subscriber: svc.serversForAccount(account).some(s => s.kind === 'server'),
        hasDomains: svc.serversForAccount(account).some(s => domains.list(s.uuid).length > 0)
      }),
      unreadNotifications: notifications.unreadCount(account.accountId),
      capabilities: svc.capabilities()
    })
  })

  app.post('/api/panel/signout', guard, async (request) => {
    accounts.revokeSession(request.account.accountId, request.sid)
    webConsole.closeForSession(request.sid)
    note(request, 'signout')
    return ok({ signedOut: true })
  })

  app.get('/api/panel/servers/:uuid', guard, async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    const { deviceId, ...view } = server
    const approval = forwards.getApproval(server.uuid)
    return ok({
      ...view,
      plan: svc.planView(svc.planForAccount(request.account)),
      forwards: forwards.list(server.uuid).map(svc.forwardView),
      domains: domains.list(server.uuid).map(svc.domainView),
      extraAddresses: svc.subdomainsOverview(server.uuid, svc.planForAccount(request.account)),
      accessRules: accessRules.list(server.uuid).map(svc.ruleView),
      udp: approval ? { status: approval.status, note: approval.status === 'denied' ? approval.note : null } : { status: 'none' },
      capabilities: svc.capabilities()
    })
  })

  orderRoutes(app, { guard, limited, ok, fail, note })

  // ── live usage ───────────────────────────────────────────────────────
  app.get('/api/panel/servers/:uuid/usage', { preHandler: requireSession, config: { rateLimit: { max: 60, timeWindow: '1 minute', keyGenerator: consoleRoutes.bySession } } }, async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    try {
      return ok(await serverUsage.usageFor(server))
    } catch (err) { return fail(reply, err, 'Live usage is not available right now.', 503) }
  })

  // ── web console ──────────────────────────────────────────────────────
  consoleRoutes(app, {
    requireSession, serverOr404, fail, ok, note, bySession: consoleRoutes.bySession,
    ownedServer: svc.ownedServer, sessionActive: accounts.sessionActive
  })

  // ── power (U3) ───────────────────────────────────────────────────────
  app.post('/api/panel/servers/:uuid/power', limited(10, {
    schema: { body: { type: 'object', required: ['action'], properties: { action: { type: 'string' }, confirm: { type: 'string' } } } }
  }), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    const { action, confirm } = request.body
    const uuid = server.uuid

    try {
      if (server.kind === 'lab') {
        // A free lab can only be ended; ending erases it.
        if (action !== 'stop') return reply.code(400).send({ success: false, error: 'A free lab can only be ended' })
        if (confirm !== 'END') return reply.code(400).send({ success: false, error: 'Type END to confirm' })
        await destroyContainer(uuid)
        svc.purgeServerRecords(uuid)
        note(request, 'server.end', uuid)
        return ok({ uuid, done: 'ended' })
      }

      if (action !== 'stop') persistedLabs.assertPlanActive(uuid)
      if (action === 'start') { await persistedLabs.startServer(uuid); note(request, 'server.start', uuid); return ok({ uuid, done: 'started' }) }
      if (action === 'stop') { await persistedLabs.stopPersistedLab(uuid); note(request, 'server.stop', uuid); return ok({ uuid, done: 'stopped' }) }
      if (action === 'restart') { await persistedLabs.restartServer(uuid); note(request, 'server.restart', uuid); return ok({ uuid, done: 'restarted' }) }
      if (action === 'reinstall') {
        if (confirm !== 'REINSTALL') return reply.code(400).send({ success: false, error: 'Type REINSTALL to confirm. Everything on the server will be replaced by a fresh system (a backup is saved first).' })
        const r = await persistedLabs.reinstallServer(uuid)
        note(request, 'server.reinstall', uuid)
        return ok({ uuid, done: 'reinstalled', backedUp: !!r.safetyBackupKey })
      }
      return reply.code(400).send({ success: false, error: 'Unknown action' })
    } catch (err) {
      return fail(reply, err, 'That did not work. Nothing was changed.')
    }
  })

  // ── access key (U4) ──────────────────────────────────────────────────
  // Replaces the key the ServerKit app uses. The private half is never sent
  // here; the app receives it on its next refresh. Keys the user added
  // themselves are untouched.
  app.post('/api/panel/servers/:uuid/rotate-key', limited(3, {
    schema: { body: { type: 'object', required: ['confirm'], properties: { confirm: { type: 'string' } } } }
  }), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    if (!savedOnly(reply, server)) return
    if (request.body.confirm !== 'ROTATE') return reply.code(400).send({ success: false, error: 'Type ROTATE to confirm' })
    try {
      const r = await keySync.rotateKey(server.uuid)
      note(request, 'key.rotate', server.uuid)
      notifications.add(request.account.accountId, { type: 'key_rotated', title: 'Server access key replaced', body: 'Open the ServerKit app to get the new key. If you did not do this, sign out other devices and change your two-factor setup.', dedupeKey: `kr-${server.uuid}-${r.rotatedAt}` })
      return ok({ rotatedAt: r.rotatedAt })
    } catch (err) { return fail(reply, err, 'The key was not changed. Your current key still works.') }
  })

  // ── backups (U7) ─────────────────────────────────────────────────────
  const backupId = (b) => b.legacy ? 'legacy' : String(b.createdAt)
  const backupView = (b) => ({ id: backupId(b), createdAt: b.createdAt || null, sizeBytes: b.sizeBytes })

  app.get('/api/panel/servers/:uuid/backups', guard, async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    if (server.kind !== 'server') return ok({ backups: [], lastBackupAt: null, lastBackupError: null, note: 'Free labs are not backed up.' })
    try {
      const list = await snapshotStore.listBackups(server.uuid)
      return ok({ backups: list.map(backupView), lastBackupAt: server.lastBackupAt, lastBackupError: server.lastBackupError, retention: svc.planForAccount(request.account).backupRetention })
    } catch (err) {
      return fail(reply, err, 'Backups cannot be listed right now. Try again soon.', 503)
    }
  })

  app.post('/api/panel/servers/:uuid/backups', limited(5), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    if (!savedOnly(reply, server)) return
    try {
      const r = await persistedLabs.backupNow(server.uuid)
      note(request, 'backup.create', server.uuid)
      return ok({ createdAt: r.createdAt, sizeBytes: r.sizeBytes })
    } catch (err) { return fail(reply, err, 'The backup did not work. Try again soon.') }
  })

  async function resolveBackup (server, id) {
    const list = await snapshotStore.listBackups(server.uuid)
    return list.find(b => backupId(b) === String(id)) || null
  }

  app.post('/api/panel/servers/:uuid/backups/restore', limited(3, {
    schema: { body: { type: 'object', required: ['id', 'confirm'], properties: { id: { type: 'string' }, confirm: { type: 'string' } } } }
  }), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    if (!savedOnly(reply, server)) return
    if (request.body.confirm !== 'RESTORE') return reply.code(400).send({ success: false, error: 'Type RESTORE to confirm. Your server will go back to that backup (your current state is saved first).' })
    try {
      const b = await resolveBackup(server, request.body.id)
      if (!b) return notFound(reply, 'Backup')
      persistedLabs.assertPlanActive(server.uuid)
      await persistedLabs.restoreBackup(server.uuid, b.key)
      note(request, 'backup.restore', server.uuid, { backup: backupId(b) })
      return ok({ restored: true })
    } catch (err) { return fail(reply, err, 'The restore did not work. Contact support if your server is not running.') }
  })

  app.get('/api/panel/servers/:uuid/backups/:id/download', limited(10), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    if (!savedOnly(reply, server)) return
    try {
      const b = await resolveBackup(server, request.params.id)
      if (!b) return notFound(reply, 'Backup')
      const url = await snapshotStore.presignedDownloadUrl(server.uuid, b.key, { filename: `server-backup-${b.createdAt || 'legacy'}.tar` })
      note(request, 'backup.download', server.uuid, { backup: backupId(b) })
      return ok({ url, expiresInSeconds: 300 })
    } catch (err) { return fail(reply, err, 'The download link could not be made. Try again soon.', 503) }
  })

  // ── port forwarding (U6) ─────────────────────────────────────────────
  app.post('/api/panel/servers/:uuid/forwards', limited(20, {
    schema: { body: { type: 'object', required: ['internalPort'], properties: { internalPort: { type: 'integer' }, protocol: { type: 'string' } } } }
  }), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    if (!savedOnly(reply, server)) return
    const protocol = request.body.protocol || 'tcp'
    if (protocol === 'udp' && !settings.udpRequestsOpen) return reply.code(400).send({ success: false, error: 'UDP is not available yet.' })
    try {
      const f = forwards.add(server.uuid, { internalPort: request.body.internalPort, protocol }, {
        plan: svc.planForAccount(request.account), range: [settings.forwardPortStart, settings.forwardPortEnd]
      })
      note(request, 'forward.add', server.uuid, { internalPort: f.internalPort, externalPort: f.externalPort, protocol })
      return ok(svc.forwardView(f))
    } catch (err) { return fail(reply, err, 'The port could not be added.') }
  })

  app.patch('/api/panel/servers/:uuid/forwards/:forwardId', limited(30, {
    schema: { body: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' } } } }
  }), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    const f = forwards.setEnabled(server.uuid, request.params.forwardId, request.body.enabled)
    if (!f) return notFound(reply, 'Port')
    note(request, request.body.enabled ? 'forward.on' : 'forward.off', server.uuid, { externalPort: f.externalPort })
    return ok(svc.forwardView(f))
  })

  app.delete('/api/panel/servers/:uuid/forwards/:forwardId', limited(30), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    if (!forwards.remove(server.uuid, request.params.forwardId)) return notFound(reply, 'Port')
    note(request, 'forward.remove', server.uuid)
    return ok({ removed: true })
  })

  // ── extra addresses: <name>.<sitesDomain> -> a port inside the server ──
  const subBody = { type: 'object', properties: { name: { type: 'string', maxLength: 100 }, domain: { type: 'string', maxLength: 260 }, port: { type: 'integer' }, mode: { type: 'string', maxLength: 20 } } }

  app.get('/api/panel/servers/:uuid/subdomains', limited(60), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    return ok(svc.subdomainsOverview(server.uuid, svc.planForAccount(request.account)))
  })

  app.post('/api/panel/servers/:uuid/subdomains', limited(20, { schema: { body: { ...subBody, required: ['name', 'port'] } } }), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    if (!savedOnly(reply, server)) return
    try {
      const plan = svc.planForAccount(request.account)
      const s = request.body.domain
        ? await subdomains.addOwn(server.uuid, request.body, { plan, settings })
        : subdomains.add(server.uuid, request.body, { plan })
      note(request, 'subdomain.add', server.uuid, { name: s.name, port: s.port, mode: s.mode })
      return ok(svc.subdomainView(s, settings.sitesDomain))
    } catch (err) { return reply.code(err.statusCode || 400).send({ success: false, error: err.message }) }
  })

  app.patch('/api/panel/servers/:uuid/subdomains/:name', limited(30, { schema: { body: subBody } }), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    try {
      const s = subdomains.update(server.uuid, request.params.name, request.body)
      note(request, 'subdomain.update', server.uuid, { name: s.name, port: s.port, mode: s.mode })
      return ok(svc.subdomainView(s, settings.sitesDomain))
    } catch (err) { return reply.code(err.statusCode || 400).send({ success: false, error: err.message }) }
  })

  app.delete('/api/panel/servers/:uuid/subdomains/:name', limited(30), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    try {
      subdomains.remove(server.uuid, request.params.name)
      note(request, 'subdomain.remove', server.uuid, { name: request.params.name })
      return ok({ removed: true })
    } catch (err) { return reply.code(err.statusCode || 400).send({ success: false, error: err.message }) }
  })

  app.post('/api/panel/servers/:uuid/udp-request', limited(5, {
    schema: { body: { type: 'object', required: ['useCase'], properties: { useCase: { type: 'string', maxLength: 600 } } } }
  }), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    if (!savedOnly(reply, server)) return
    if (!settings.udpRequestsOpen) return reply.code(400).send({ success: false, error: 'UDP is not available yet.' })
    try {
      forwards.requestUdp(server.uuid, request.account.accountId, request.body.useCase)
      note(request, 'udp.request', server.uuid)
      return ok({ status: 'requested' })
    } catch (err) { return fail(reply, err, 'The request could not be sent.') }
  })

  // ── IP allow-list (U6) ───────────────────────────────────────────────
  app.post('/api/panel/servers/:uuid/access-rules', limited(20, {
    schema: { body: { type: 'object', required: ['cidr'], properties: { cidr: { type: 'string', maxLength: 64 }, note: { type: 'string', maxLength: 100 } } } }
  }), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    try {
      const r = accessRules.add(server.uuid, request.body)
      note(request, 'rule.add', server.uuid, { cidr: r.cidr })
      return ok(svc.ruleView(r))
    } catch (err) { return fail(reply, err, 'The rule could not be added.') }
  })

  app.delete('/api/panel/servers/:uuid/access-rules/:ruleId', limited(30), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    if (!accessRules.remove(server.uuid, request.params.ruleId)) return notFound(reply, 'Rule')
    note(request, 'rule.remove', server.uuid)
    return ok({ removed: true })
  })

  // ── domains (U5) ─────────────────────────────────────────────────────
  app.post('/api/panel/servers/:uuid/domains', limited(10, {
    schema: { body: { type: 'object', required: ['hostname'], properties: { hostname: { type: 'string', maxLength: 260 } } } }
  }), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    if (!savedOnly(reply, server)) return
    try {
      const d = domains.add(server.uuid, request.account.accountId, request.body, settings)
      note(request, 'domain.add', server.uuid, { hostname: d.hostname })
      return ok(svc.domainView(d))
    } catch (err) { return fail(reply, err, 'The domain could not be added.') }
  })

  app.post('/api/panel/servers/:uuid/domains/:domainId/check', limited(20), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    const d = domains.get(request.params.domainId)
    if (!d || d.uuid !== server.uuid) return notFound(reply, 'Domain')
    try {
      const { domain } = await domains.check(d, settings)
      note(request, 'domain.check', server.uuid, { hostname: d.hostname, verified: domain.verified })
      return ok(svc.domainView(domain))
    } catch (err) { return fail(reply, err, 'DNS could not be checked right now. Try again in a minute.', 503) }
  })

  app.delete('/api/panel/servers/:uuid/domains/:domainId', limited(20), async (request, reply) => {
    const server = serverOr404(request, reply); if (!server) return
    const d = domains.get(request.params.domainId)
    if (!d || !domains.remove(server.uuid, d.domainId)) return notFound(reply, 'Domain')
    subdomains.removeUnder(server.uuid, d.hostname)
    note(request, 'domain.remove', server.uuid, { hostname: d.hostname })
    return ok({ removed: true })
  })

  // ── SSH keys (U4) ────────────────────────────────────────────────────
  async function syncKeys (account) {
    const applied = []; const failed = []
    for (const s of svc.serversForAccount(account).filter(x => x.kind === 'server' && x.status === 'running')) {
      const rec = require('../lib/persisted-lab-store').findByUuid(s.uuid)
      if (!rec) continue
      try { await keySync.applyAuthorizedKeys(rec); applied.push(s.uuid) } catch { failed.push(s.uuid) }
    }
    return { applied: applied.length, failed: failed.length }
  }

  app.get('/api/panel/keys', guard, async (request) => ok(sshKeys.listForAccount(request.account.accountId).map(svc.keyView)))

  app.post('/api/panel/keys', limited(10, {
    schema: { body: { type: 'object', required: ['publicKey'], properties: { publicKey: { type: 'string', maxLength: 4200 }, label: { type: 'string', maxLength: 80 }, uuid: { type: ['string', 'null'] } } } }
  }), async (request, reply) => {
    const { account } = request
    const uuid = request.body.uuid || null
    if (uuid && !svc.ownedServer(account, uuid)) return notFound(reply)
    try {
      const k = sshKeys.add(account.accountId, { publicKey: request.body.publicKey, label: request.body.label, uuid })
      note(request, 'key.add', uuid, { fingerprint: k.fingerprint })
      const sync = await syncKeys(account)
      return ok({ key: svc.keyView(k), sync })
    } catch (err) { return fail(reply, err, 'The key could not be added.') }
  })

  app.delete('/api/panel/keys/:keyId', limited(20), async (request, reply) => {
    const k = sshKeys.remove(request.account.accountId, request.params.keyId)
    if (!k) return notFound(reply, 'Key')
    note(request, 'key.remove', k.uuid, { fingerprint: k.fingerprint })
    return ok({ removed: true, sync: await syncKeys(request.account) })
  })

  // ── notifications, activity ──────────────────────────────────────────
  app.get('/api/panel/notifications', guard, async (request) => ok({
    items: notifications.list(request.account.accountId).map(n => ({ id: n.id, type: n.type, title: n.title, body: n.body, createdAt: n.createdAt, read: !!n.readAt })),
    unread: notifications.unreadCount(request.account.accountId)
  }))

  app.post('/api/panel/notifications/read', guard, async (request) => ok({ marked: notifications.markRead(request.account.accountId, (request.body && request.body.id) || null) }))

  app.get('/api/panel/activity', guard, async (request) => ok(
    audit.forAccount(request.account.accountId, 100).map(e => ({ at: e.at, action: e.action, target: e.target, detail: e.meta }))
  ))

  // ── support (U10) ────────────────────────────────────────────────────
  app.get('/api/panel/tickets', guard, async (request) => ok(tickets.forAccount(request.account.accountId).map(svc.ticketSummary)))

  app.post('/api/panel/tickets', limited(5, {
    schema: { body: { type: 'object', required: ['subject', 'body'], properties: { subject: { type: 'string', maxLength: 140 }, body: { type: 'string', maxLength: 4200 }, uuid: { type: ['string', 'null'] } } } }
  }), async (request, reply) => {
    const uuid = request.body.uuid || null
    if (uuid && !svc.ownedServer(request.account, uuid)) return notFound(reply)
    try {
      const t = tickets.open(request.account.accountId, { subject: request.body.subject, body: request.body.body, uuid })
      note(request, 'ticket.open', uuid, { ticketId: t.ticketId })
      return ok(svc.ticketView(t))
    } catch (err) { return fail(reply, err, 'The ticket could not be opened.') }
  })

  function ownTicket (request, reply) {
    const t = tickets.get(request.params.ticketId)
    if (!t || t.accountId !== request.account.accountId) { notFound(reply, 'Ticket'); return null }
    return t
  }

  app.get('/api/panel/tickets/:ticketId', guard, async (request, reply) => {
    const t = ownTicket(request, reply); if (!t) return
    return ok(svc.ticketView(t))
  })

  app.post('/api/panel/tickets/:ticketId/reply', limited(20, {
    schema: { body: { type: 'object', required: ['body'], properties: { body: { type: 'string', maxLength: 4200 } } } }
  }), async (request, reply) => {
    const t = ownTicket(request, reply); if (!t) return
    try { return ok(svc.ticketView(tickets.reply(t.ticketId, 'user', request.body.body))) } catch (err) { return fail(reply, err, 'The reply could not be sent.') }
  })

  // The owner lets support open a terminal on this ticket's server, or stops it.
  app.post('/api/panel/tickets/:ticketId/access', limited(20, {
    schema: { body: { type: 'object', required: ['allow'], properties: { allow: { type: 'boolean' } } } }
  }), async (request, reply) => {
    const t = ownTicket(request, reply); if (!t) return
    if (request.body.allow && !svc.ownedServer(request.account, t.uuid)) return notFound(reply)
    try {
      const updated = tickets.allowAccess(t.ticketId, request.body.allow)
      note(request, request.body.allow ? 'support.access_allowed' : 'support.access_removed', t.uuid, { ticketId: t.ticketId })
      webConsole.sweep() // an open support terminal closes at once
      return ok(svc.ticketView(updated))
    } catch (err) { return fail(reply, err, 'That could not be changed.') }
  })

  app.post('/api/panel/tickets/:ticketId/close', guard, async (request, reply) => {
    const t = ownTicket(request, reply); if (!t) return
    const closed = tickets.setStatus(t.ticketId, 'closed')
    webConsole.sweep()
    return ok(svc.ticketView(closed))
  })

  app.get('/api/panel/help', guard, async () => ok({
    plans: plans.list().filter(p => p.active).map(svc.planView),
    capabilities: svc.capabilities()
  }))

  // ── account (U1) ─────────────────────────────────────────────────────
  app.get('/api/panel/sessions', guard, async (request) => ok(
    accounts.listSessions(request.account.accountId).map(s => ({
      sessionId: s.sessionId, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, userAgent: s.userAgent, current: s.sessionId === request.sid
    }))
  ))

  app.delete('/api/panel/sessions/:sessionId', limited(20), async (request, reply) => {
    if (!accounts.revokeSession(request.account.accountId, request.params.sessionId)) return notFound(reply, 'Session')
    note(request, 'session.revoke')
    return ok({ revoked: true })
  })

  app.post('/api/panel/sessions/revoke-others', limited(10), async (request) => {
    const n = accounts.revokeAllSessions(request.account.accountId, request.sid)
    note(request, 'session.revoke_others', null, { count: n })
    return ok({ revoked: n })
  })

  app.post('/api/panel/account/email', limited(5, {
    schema: { body: { type: 'object', required: ['email'], properties: { email: { type: 'string', maxLength: 260 } } } }
  }), async (request, reply) => {
    if (!outbound.mailConfigured()) return reply.code(503).send({ success: false, error: 'Email is not set up on this service yet, so a confirmation code cannot be sent.' })
    try {
      const { email, code } = accounts.beginEmailLink(request.account.accountId, request.body.email)
      try {
        await outbound.sendMail({ to: email, subject: 'Your ServerKit Labs confirmation code', text: `Your confirmation code is ${code}. It expires in 15 minutes. If you did not ask for this, ignore this message.` })
      } catch (err) {
        accounts.cancelEmailLink(request.account.accountId)
        reply.log.error(err)
        return reply.code(503).send({ success: false, error: 'The confirmation email could not be sent. Try again later.' })
      }
      note(request, 'email.link_requested')
      return ok({ sentTo: email })
    } catch (err) { return fail(reply, err, 'The email could not be linked.') }
  })

  app.post('/api/panel/account/email/confirm', limited(10, {
    schema: { body: { type: 'object', required: ['code'], properties: { code: { type: 'string', maxLength: 16 } } } }
  }), async (request, reply) => {
    try {
      const a = accounts.confirmEmail(request.account.accountId, request.body.code)
      note(request, 'email.linked')
      return ok(accounts.publicView(a))
    } catch (err) { return fail(reply, err, 'The code could not be checked.') }
  })

  app.post('/api/panel/account/2fa/start', limited(5), async (request, reply) => {
    try { return ok(accounts.beginTotp(request.account.accountId)) } catch (err) { return fail(reply, err, 'Two-factor setup could not start.') }
  })

  app.post('/api/panel/account/2fa/confirm', limited(10, {
    schema: { body: { type: 'object', required: ['code'], properties: { code: { type: 'string', maxLength: 16 } } } }
  }), async (request, reply) => {
    try {
      accounts.confirmTotp(request.account.accountId, request.body.code)
      note(request, '2fa.enabled')
      return ok({ enabled: true })
    } catch (err) { return fail(reply, err, 'The code could not be checked.') }
  })

  app.post('/api/panel/account/2fa/disable', limited(10, {
    schema: { body: { type: 'object', required: ['code'], properties: { code: { type: 'string', maxLength: 16 } } } }
  }), async (request, reply) => {
    try {
      accounts.disableTotp(request.account.accountId, request.body.code)
      note(request, '2fa.disabled')
      return ok({ enabled: false })
    } catch (err) { return fail(reply, err, 'The code could not be checked.') }
  })

  app.post('/api/panel/account/delete', limited(3, {
    schema: { body: { type: 'object', required: ['confirm'], properties: { confirm: { type: 'string' } } } }
  }), async (request, reply) => {
    if (request.body.confirm !== 'DELETE') return reply.code(400).send({ success: false, error: 'Type DELETE to confirm' })
    const a = accounts.requestDeletion(request.account.accountId)
    note(request, 'account.delete_requested')
    return ok({ deletionRequestedAt: a.deletionRequestedAt, deletesAfterDays: settings.accountDeletionDelayDays })
  })

  app.post('/api/panel/account/delete/cancel', guard, async (request) => {
    accounts.cancelDeletion(request.account.accountId)
    note(request, 'account.delete_cancelled')
    return ok({ cancelled: true })
  })

  // Everything we hold about the account, as one download. No secrets.
  app.get('/api/panel/account/export', limited(3), async (request, reply) => {
    const { account } = request
    const servers = svc.serversForAccount(account)
    note(request, 'account.export')
    reply.header('Content-Disposition', 'attachment; filename="serverkit-labs-export.json"')
    return ok({
      exportedAt: Date.now(),
      account: accounts.publicView(account),
      servers: servers.map(({ deviceId, ...s }) => s),
      forwards: servers.flatMap(s => forwards.list(s.uuid).map(svc.forwardView)),
      domains: servers.flatMap(s => domains.list(s.uuid).map(d => ({ hostname: d.hostname, serverUuid: s.uuid, verified: d.verified }))),
      accessRules: servers.flatMap(s => accessRules.list(s.uuid).map(svc.ruleView)),
      sshKeys: sshKeys.listForAccount(account.accountId).map(svc.keyView),
      tickets: tickets.forAccount(account.accountId).map(svc.ticketView),
      activity: audit.forAccount(account.accountId, 1000).map(e => ({ at: e.at, action: e.action, target: e.target }))
    })
  })
}
