'use strict'

const accounts = require('../lib/platform/accounts')
const credentials = require('../lib/platform/credentials')
const allowances = require('../lib/platform/allowances')
const plans = require('../lib/platform/plans')
const instanceNames = require('../lib/platform/instance-names')
const persistedStore = require('../lib/persisted-lab-store')
const persistedLabs = require('../lib/persisted-lab-lifecycle')
const { panelUrl } = require('../lib/platform/panel-address')
const { settings, saveSettings } = require('../settings')

// Registered users (anyone with a confirmed email, from the app or the web):
// give them servers, mark payments, answer their orders. Registered by
// admin-platform-routes.js, which owns the roles and the audit helper.

module.exports = function adminCustomerRoutes (app, { viewer, owner, ok, bad, note }) {
  const registered = (a) => !!(a.email && a.emailVerified)

  function serverOf (deviceId) {
    const rec = persistedStore.get(deviceId)
    return rec && rec.state !== 'deleted' ? { uuid: rec.uuid, name: instanceNames.nameFor(rec.uuid), state: rec.state } : null
  }

  function customer (a) {
    return {
      accountId: a.accountId,
      email: a.email,
      registeredOn: a.origin === 'web' ? 'web' : 'app',
      usesApp: a.deviceIds.some(d => !d.startsWith('web-')),
      createdAt: a.createdAt,
      allowances: allowances.forAccount(a.accountId).map(x => ({ ...allowances.view(x), server: serverOf(x.deviceId) })),
      // Servers bought in the app; those given here are listed with their allowance.
      appServers: a.deviceIds.filter(d => !d.startsWith('web-')).map(serverOf).filter(Boolean)
    }
  }

  const link = (request, accountId) => {
    const { token, expiresAt } = credentials.createSetupToken(accountId)
    const base = panelUrl() || `https://${request.headers.host}/panel/`
    return { url: `${base}#/setup/${token}`, expiresAt }
  }

  const applied = () => { if (allowances.apply(settings)) saveSettings() }

  // Never give or sell a server there is no room for.
  function needRoom () {
    if (!settings.persistedLabsEnabled) throw new Error('Saved servers are switched off')
    if (!persistedLabs.canSellServer()) throw new Error('No room for another server. Add capacity or end an allowance first.')
  }

  const act = (path, guard, run) => app.post(path, guard, async (request, reply) => {
    try { return ok(await run(request, request.body || {})) } catch (err) { return bad(reply, err) }
  })

  app.get('/api/admin/customers', viewer, async (request) => {
    const q = String(request.query.q || '').trim().toLowerCase()
    const found = accounts.all().filter(registered)
      .filter(a => !q || a.email.includes(q) || a.accountId.startsWith(q))
      .sort((a, b) => b.createdAt - a.createdAt)
    return ok({
      total: found.length,
      customers: found.slice(0, 100).map(customer),
      orders: allowances.pendingOrders().map(o => ({ ...o, email: (accounts.getById(o.accountId) || {}).email || null, planName: (plans.get(o.planId) || {}).name || o.planId })),
      plans: plans.list().filter(p => p.active && p.kind === 'server').map(p => ({ planId: p.planId, name: p.name }))
    })
  })

  act('/api/admin/customers', owner, (request, body) => {
    const a = credentials.addByEmail(body.email)
    note(request, 'customer.add', a.accountId)
    return { accountId: a.accountId, setup: link(request, a.accountId) }
  })

  act('/api/admin/customers/:accountId/setup-link', owner, (request) => {
    const out = link(request, request.params.accountId)
    note(request, 'customer.setup_link', request.params.accountId)
    return out
  })

  act('/api/admin/customers/:accountId/allowances', owner, (request, body) => {
    needRoom()
    const a = allowances.create({ accountId: request.params.accountId, planId: body.planId, days: body.days, autoRenew: body.autoRenew, graceDays: body.graceDays, note: body.note }, request.admin.username)
    applied()
    note(request, 'allowance.create', a.accountId, { planId: a.planId, days: a.days, autoRenew: a.autoRenew })
    return allowances.view(a)
  })

  act('/api/admin/allowances/:id', owner, (request, body) => {
    const { id } = request.params
    const by = request.admin.username
    const run = {
      paid: () => allowances.markPaid(id, by),
      extend: () => allowances.extend(id, by),
      autorenew: () => allowances.setAutoRenew(id, body.on === true, by),
      end: () => allowances.end(id, by)
    }[body.action]
    if (!run) throw new Error('Unknown action')
    const a = run()
    applied()
    note(request, `allowance.${body.action}`, a.accountId, { allowanceId: id, on: body.on })
    return allowances.view(a)
  })

  act('/api/admin/orders/:id/approve', owner, (request, body) => {
    needRoom()
    const a = allowances.approveOrder(request.params.id, { days: body.days, autoRenew: body.autoRenew, graceDays: body.graceDays }, request.admin.username)
    applied()
    note(request, 'order.approve', a.accountId, { orderId: request.params.id })
    return allowances.view(a)
  })

  act('/api/admin/orders/:id/reject', owner, (request, body) => {
    const o = allowances.rejectOrder(request.params.id, body.reason, request.admin.username)
    note(request, 'order.reject', o.accountId, { orderId: o.orderId })
    return { rejected: true }
  })
}
