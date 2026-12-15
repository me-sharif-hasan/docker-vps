'use strict'

const clients = require('../lib/api/clients')
const policyMod = require('../lib/api/policy')
const usage = require('../lib/api/usage')
const vms = require('../lib/api/vms')
const audit = require('../lib/platform/audit')
const { requireRole } = require('../lib/platform/admin-guard')

// Admin side of the on-premise API: pricing, clients, credits and keys.
// Reading needs the viewer role. Anything that changes money, access or
// pricing needs owner. Every change is audited under the admin's name.

const MICRO = policyMod.MICRO

module.exports = async function adminApiRoutes (app) {
  const ok = (data) => ({ success: true, data })
  const bad = (reply, err, code = 400) => reply.code(code).send({ success: false, error: err.message || String(err) })
  const viewer = { preHandler: requireRole('viewer') }
  const owner = { preHandler: requireRole('owner') }
  const note = (request, action, target = null, meta = {}) => audit.record({ actor: { type: 'admin', id: request.admin.username }, action: `admin.${action}`, target, meta })
  const clientOr404 = (request, reply) => {
    const c = clients.get(request.params.id)
    if (!c) { bad(reply, new Error('API client not found'), 404); return null }
    return c
  }

  const clientRow = (c) => {
    const live = vms.live(c.clientId)
    return {
      clientId: c.clientId, name: c.name, contact: c.contact, status: c.status, createdAt: c.createdAt,
      credits: c.balanceMicro / MICRO, lapsedAt: c.lapsedAt,
      vmCount: live.length, running: live.filter(v => vms.statusOf(v) === 'running').length,
      spentToday: usage.spentOn(c.clientId, usage.dayOf(Date.now())) / MICRO,
      runwaySeconds: vms.runwaySeconds(c), policy: c.policy || {}
    }
  }

  // ── pricing ──────────────────────────────────────────────────────────
  app.get('/api/admin/api-policy', viewer, async () => ok({
    policy: policyMod.current(), ranges: policyMod.RANGES, defaults: policyMod.DEFAULTS,
    history: policyMod.history(20).map(h => ({ version: h.version, at: h.at, by: h.by, params: h.params }))
  }))

  app.put('/api/admin/api-policy', owner, async (request, reply) => {
    try {
      const saved = policyMod.save(request.body || {}, request.admin.username)
      note(request, 'api_policy.save', `v${saved.version}`)
      return ok({ policy: saved })
    } catch (err) { return bad(reply, err) }
  })

  // Price of some sizes under draft numbers, before saving them.
  app.post('/api/admin/api-policy/preview', viewer, async (request, reply) => {
    try {
      const { version, ...base } = policyMod.current()
      const params = { version, ...policyMod.validate((request.body && request.body.params) || {}, base) }
      const sizes = Array.isArray(request.body && request.body.sizes) && request.body.sizes.length ? request.body.sizes.slice(0, 20) : [{ memoryMb: 1024, cpuCores: 1, diskGb: 20 }]
      return ok({
        reference: policyMod.quote(params, { memoryMb: params.referenceRamGb * 1024, cpuCores: params.referenceVcpu, diskGb: params.referenceDiskGb }),
        sizes: sizes.map(s => ({ ...s, quote: policyMod.quote(params, { memoryMb: Number(s.memoryMb), cpuCores: Number(s.cpuCores), diskGb: Number(s.diskGb) }) }))
      })
    } catch (err) { return bad(reply, err) }
  })

  // ── clients ──────────────────────────────────────────────────────────
  app.get('/api/admin/api-clients', viewer, async () => ok({ clients: clients.all().map(clientRow) }))

  app.post('/api/admin/api-clients', owner, async (request, reply) => {
    try {
      const c = clients.create(request.body || {}, request.admin.username)
      note(request, 'api_client.create', c.clientId, { name: c.name })
      return ok(clientRow(c))
    } catch (err) { return bad(reply, err) }
  })

  app.get('/api/admin/api-clients/:id', viewer, async (request, reply) => {
    const c = clientOr404(request, reply); if (!c) return
    const today = usage.dayOf(Date.now())
    const days = usage.daily(c.clientId, usage.dayOf(Date.now() - 29 * 86_400_000), today)
    const names = Object.fromEntries(vms.allOf(c.clientId).map(v => [v.vmId, v.name]))
    return ok({
      ...clientRow(c),
      effectivePolicy: policyMod.effective(c),
      keys: clients.keysFor(c.clientId).map(clients.keyView),
      ledger: clients.ledgerFor(c.clientId, { limit: 50 }).items.map(e => ({ at: e.at, type: e.type, credits: e.micro / MICRO, balanceAfter: e.balanceAfterMicro / MICRO, reason: e.reason, by: e.by })),
      usage: days.map(d => ({ day: d.day, credits: d.micro / MICRO, seconds: d.seconds, vms: d.vms.map(v => ({ vmId: v.vmId, name: names[v.vmId] || null, credits: v.micro / MICRO, seconds: v.seconds })) })),
      vms: vms.allOf(c.clientId).filter(v => v.status !== 'deleted').sort((a, b) => b.createdAt - a.createdAt).map(vms.adminView)
    })
  })

  app.patch('/api/admin/api-clients/:id', owner, async (request, reply) => {
    const c = clientOr404(request, reply); if (!c) return
    try {
      const u = clients.update(c.clientId, request.body || {})
      note(request, 'api_client.update', c.clientId, { fields: Object.keys(request.body || {}) })
      return ok(clientRow(u))
    } catch (err) { return bad(reply, err) }
  })

  app.post('/api/admin/api-clients/:id/credits', owner, async (request, reply) => {
    const c = clientOr404(request, reply); if (!c) return
    try {
      const e = clients.addCredits(c.clientId, request.body && request.body.credits, request.body && request.body.reason, request.admin.username)
      vms.syncEntitlements() // a client back in credit gets its stopped servers' entitlement back at once
      note(request, 'api_client.credits', c.clientId, { credits: e.micro / MICRO, reason: e.reason })
      return ok({ credits: e.balanceAfterMicro / MICRO })
    } catch (err) { return bad(reply, err) }
  })

  // ── keys ─────────────────────────────────────────────────────────────
  // The secret is returned here, once. Only its hash is kept.
  app.post('/api/admin/api-clients/:id/keys', owner, async (request, reply) => {
    const c = clientOr404(request, reply); if (!c) return
    try {
      const { key, secret } = clients.createKey(c.clientId, request.body && request.body.label, request.admin.username)
      note(request, 'api_key.create', c.clientId, { keyId: key.keyId, label: key.label })
      return ok({ ...clients.keyView(key), oauthClientId: key.keyId, clientSecret: secret })
    } catch (err) { return bad(reply, err) }
  })

  app.delete('/api/admin/api-clients/:id/keys/:keyId', owner, async (request, reply) => {
    const c = clientOr404(request, reply); if (!c) return
    try {
      clients.revokeKey(c.clientId, request.params.keyId)
      note(request, 'api_key.revoke', c.clientId, { keyId: request.params.keyId })
      return ok({ revoked: true })
    } catch (err) { return bad(reply, err, 404) }
  })
}
