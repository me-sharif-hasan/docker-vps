'use strict'

const { settings } = require('../settings')
const { computeEntitlement, Tier } = require('../lib/entitlement')
const verifiedEntitlements = require('../lib/verified-entitlement-store')
const persistedStore = require('../lib/persisted-lab-store')
const { isValidUuid } = require('../validate')
const accounts = require('../lib/platform/accounts')
const credentials = require('../lib/platform/credentials')
const instanceNames = require('../lib/platform/instance-names')
const google = require('../lib/platform/google-identity')
const audit = require('../lib/platform/audit')
const svc = require('../lib/platform/service')
const lifecycle = require('../lib/persisted-lab-lifecycle')
const subdomains = require('../lib/platform/subdomains')
const { refusal } = require('../lib/platform/reason')
const domains = require('../lib/platform/domains')
const notifications = require('../lib/platform/notifications')
const { alertsFor } = require('../lib/platform/alerts-for')
const { panelUrl } = require('../lib/platform/panel-address')

// What the app needs for its App Server screens. Under /labs/*, so the
// bearer guard in server.js applies. Account changes additionally require the
// device id AND the uuid of that device's saved server, the same two secrets
// the pairing code asks for.

const deviceId = { type: 'string', minLength: 1, maxLength: 128 }
const idToken = { type: 'string', minLength: 1, maxLength: 4096 }
const owner = { deviceId, uuid: { type: 'string', maxLength: 64 } }
const body = (extra, required) => ({ body: { type: 'object', required: ['deviceId', 'uuid', ...required], properties: { ...owner, ...extra } } })
const limit = (max) => ({ rateLimit: { max, timeWindow: '1 minute' } })

const savedServer = (id) => {
  const record = persistedStore.get(id)
  return record && record.state !== 'deleted' ? record : null
}

const view = (account, request) => ({
  ...(panelUrl(request) ? { panelUrl: panelUrl(request) } : {}),
  email: account.googleSub ? account.email : null,
  googleLinked: !!account.googleSub,
  hasPassword: !!account.passwordHash
})

module.exports = async function appServerRoutes (app) {
  const ok = (data) => ({ success: true, data })

  app.get('/labs/app-server', {
    config: limit(30),
    schema: { querystring: { type: 'object', required: ['deviceId'], properties: { deviceId } } }
  }, async (request) => {
    const id = request.query.deviceId
    const entitlement = computeEntitlement({ deviceId: id, settings, verifiedEntitlement: verifiedEntitlements.get(id) })
    const record = savedServer(id)
    const subscribed = entitlement.persisted || entitlement.tier === Tier.SUBSCRIBER
    const room = !!record || lifecycle.canSellServer()
    return ok({
      subscribed,
      // With no room, stop selling; someone who already paid keeps the button to retry.
      available: !!settings.persistedLabsEnabled && (subscribed || room),
      server: record ? (() => { const name = instanceNames.nameFor(record.uuid); return { uuid: record.uuid, state: record.state, name, subdomain: settings.sitesDomain ? `${name}.${settings.sitesDomain}` : null } })() : null
    })
  })

  // Notices for this device. The app decides what is unseen; we only decide
  // who a notice is meant for.
  app.post('/labs/notices', {
    config: limit(30),
    schema: { body: { type: 'object', required: ['deviceId'], properties: { deviceId } } }
  }, async (request) => {
    const record = savedServer(request.body.deviceId)
    // Their own warnings first: the app's banner shows the first one not yet seen.
    return ok({
      items: [...alertsFor(request.body.deviceId), ...notifications.noticesFor({
        deviceId: request.body.deviceId,
        subscriber: !!record,
        hasDomains: !!record && domains.list(record.uuid).length > 0
      })]
    })
  })

  function ownedAccount (request, reply) {
    const { deviceId: id, uuid } = request.body
    const record = savedServer(id)
    if (!isValidUuid(uuid) || !record || record.uuid !== uuid) {
      reply.code(404).send({ success: false, error: 'Server not found' })
      return null
    }
    return accounts.ensureForDevice(id, svc.purchaseTokenFor(id))
  }

  const refuse = (reply, err) => reply.code(err.statusCode || 400).send({ success: false, error: err.message, ...(err.reason || {}) })
  const note = (account, action) => audit.record({ actor: { type: 'user', id: account.accountId }, accountId: account.accountId, action, meta: {} })

  app.post('/labs/app-server/name', {
    config: limit(10),
    schema: body({ name: { type: 'string', minLength: 1, maxLength: 64 } }, ['name'])
  }, async (request, reply) => {
    const account = ownedAccount(request, reply)
    if (!account) return reply
    try {
      const name = instanceNames.rename(request.body.uuid, request.body.name)
      note(account, 'server.rename')
      return ok({ name })
    } catch (err) { return refuse(reply, err) }
  })

  // Extra addresses (<name>.<domain> -> a port inside the server). Same rules
  // as the web panel; the plan decides how many.
  const subFields = { name: { type: 'string', maxLength: 100 }, domain: { type: 'string', maxLength: 260 }, port: { type: 'integer' }, mode: { type: 'string', maxLength: 20 } }
  const subAction = (path, required, run) => app.post(path, { config: limit(30), schema: body(subFields, required) }, async (request, reply) => {
    const account = ownedAccount(request, reply)
    if (!account) return reply
    try {
      const out = await run(request.body, account)
      return ok({ ...svc.subdomainsOverview(request.body.uuid, svc.planForAccount(account)), result: out || null })
    } catch (err) { return refuse(reply, err) }
  })
  subAction('/labs/app-server/subdomains', [], () => null)
  subAction('/labs/app-server/subdomains/add', ['name', 'port'], async (b, account) => {
    const plan = svc.planForAccount(account)
    const s = b.domain ? await subdomains.addOwn(b.uuid, b, { plan, settings }) : subdomains.add(b.uuid, b, { plan })
    note(account, 'subdomain.add')
    return svc.subdomainView(s, settings.sitesDomain)
  })
  subAction('/labs/app-server/subdomains/update', ['name'], (b, account) => {
    const s = subdomains.update(b.uuid, b.name, b)
    note(account, 'subdomain.update')
    return svc.subdomainView(s, settings.sitesDomain)
  })
  subAction('/labs/app-server/subdomains/remove', ['name'], (b, account) => {
    subdomains.remove(b.uuid, b.name)
    note(account, 'subdomain.remove')
    return { removed: true }
  })

  // The owner's own domains: list one, read its records, check them.
  const listed = (b) => {
    const d = domains.find(b.uuid, String(b.domain).trim().toLowerCase())
    if (!d) throw refusal('domain_not_found', 'Domain not found', { statusCode: 404 })
    return d
  }
  subAction('/labs/app-server/domains/add', ['domain'], (b, account) => {
    if (!svc.planForAccount(account).maxSubdomains) throw refusal('plan_no_domains', 'Your plan does not include own domains', { statusCode: 403 })
    const d = domains.add(b.uuid, account.accountId, { hostname: b.domain }, settings)
    note(account, 'domain.add')
    return svc.domainView(d)
  })
  subAction('/labs/app-server/domains/check', ['domain'], async (b) => svc.domainView((await domains.check(listed(b), settings)).domain))
  subAction('/labs/app-server/domains/remove', ['domain'], (b, account) => {
    const d = listed(b)
    domains.remove(b.uuid, d.domainId)
    subdomains.removeUnder(b.uuid, d.hostname)
    note(account, 'domain.remove')
    return { removed: true }
  })

  // Start / stop / restart from the app, for when the server hangs or ssh is
  // dead. Same two secrets as every account change (device id + server uuid).
  app.post('/labs/app-server/power', {
    config: limit(6),
    schema: body({ action: { type: 'string', enum: ['start', 'stop', 'restart'] } }, ['action'])
  }, async (request, reply) => {
    const account = ownedAccount(request, reply)
    if (!account) return reply
    const { uuid, action } = request.body
    try {
      if (action !== 'stop') lifecycle.assertPlanActive(uuid)
      if (action === 'start') await lifecycle.startServer(uuid)
      else if (action === 'stop') await lifecycle.forceStopServer(uuid)
      else await lifecycle.forceRestartServer(uuid)
      note(account, `server.${action}`)
      const record = savedServer(request.body.deviceId)
      return ok({ state: record ? record.state : 'unknown' })
    } catch (err) {
      request.log.warn({ err, action }, 'power action failed')
      if (/^Another operation|is suspended|plan has ended/.test(err.message)) return reply.code(409).send({ success: false, error: err.message })
      return reply.code(err.statusCode || 400).send({ success: false, error: 'The server could not be ' + (action === 'start' ? 'started' : action === 'stop' ? 'stopped' : 'restarted') + '. Try again in a minute.' })
    }
  })

  app.post('/labs/panel/account', { config: limit(30), schema: body({}, []) }, async (request, reply) => {
    const account = ownedAccount(request, reply)
    return account ? ok(view(account, request)) : reply
  })

  app.post('/labs/panel/google', { config: limit(10), schema: body({ idToken }, ['idToken']) }, async (request, reply) => {
    const account = ownedAccount(request, reply)
    if (!account) return reply
    try {
      const identity = await google.verifyIdToken(request.body.idToken)
      const linked = credentials.linkGoogle(account.accountId, identity)
      note(linked, 'account.google.link')
      return ok(view(linked, request))
    } catch (err) { return refuse(reply, err) }
  })

  app.post('/labs/panel/password', {
    config: limit(5),
    schema: body({ idToken, password: { type: 'string', maxLength: 256 } }, ['idToken', 'password'])
  }, async (request, reply) => {
    const account = ownedAccount(request, reply)
    if (!account) return reply
    try {
      const identity = await google.verifyIdToken(request.body.idToken)
      const updated = await credentials.setPassword(account.accountId, identity, request.body.password)
      note(updated, 'account.password.set')
      return ok(view(updated, request))
    } catch (err) { return refuse(reply, err) }
  })
}
