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
const subdomains = require('../lib/platform/subdomains')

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

const view = (account) => ({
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
    return ok({
      subscribed: entitlement.persisted || entitlement.tier === Tier.SUBSCRIBER,
      available: !!settings.persistedLabsEnabled,
      server: record ? (() => { const name = instanceNames.nameFor(record.uuid); return { uuid: record.uuid, state: record.state, name, subdomain: settings.sitesDomain ? `${name}.${settings.sitesDomain}` : null } })() : null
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

  const refuse = (reply, err) => reply.code(err.statusCode || 400).send({ success: false, error: err.message })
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
  const subFields = { name: { type: 'string', maxLength: 40 }, port: { type: 'integer' }, mode: { type: 'string', maxLength: 20 } }
  const subAction = (path, required, run) => app.post(path, { config: limit(30), schema: body(subFields, required) }, async (request, reply) => {
    const account = ownedAccount(request, reply)
    if (!account) return reply
    try {
      const out = run(request.body, account)
      return ok({ ...svc.subdomainsOverview(request.body.uuid, svc.planForAccount(account)), result: out || null })
    } catch (err) { return refuse(reply, err) }
  })
  subAction('/labs/app-server/subdomains', [], () => null)
  subAction('/labs/app-server/subdomains/add', ['name', 'port'], (b, account) => {
    const s = subdomains.add(b.uuid, b, { plan: svc.planForAccount(account) })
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

  app.post('/labs/panel/account', { config: limit(30), schema: body({}, []) }, async (request, reply) => {
    const account = ownedAccount(request, reply)
    return account ? ok(view(account)) : reply
  })

  app.post('/labs/panel/google', { config: limit(10), schema: body({ idToken }, ['idToken']) }, async (request, reply) => {
    const account = ownedAccount(request, reply)
    if (!account) return reply
    try {
      const identity = await google.verifyIdToken(request.body.idToken)
      const linked = credentials.linkGoogle(account.accountId, identity)
      note(linked, 'account.google.link')
      return ok(view(linked))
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
      return ok(view(updated))
    } catch (err) { return refuse(reply, err) }
  })
}
