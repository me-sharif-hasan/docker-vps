'use strict'

const crypto = require('crypto')
const accounts = require('../lib/platform/accounts')
const allowances = require('../lib/platform/allowances')
const persistedStore = require('../lib/persisted-lab-store')
const persistedLabs = require('../lib/persisted-lab-lifecycle')
const outbound = require('../lib/platform/outbound')

// Ordering a server on the web panel, and creating it once it is approved.
// Registered by panel-routes.js, which owns the session guard.

module.exports = function panelOrderRoutes (app, { guard, limited, ok, fail, note }) {
  const hasServer = (deviceId) => {
    const rec = persistedStore.get(deviceId)
    return !!rec && rec.state !== 'deleted'
  }

  app.get('/api/panel/store', guard, async (request) => {
    const { accountId, email, emailVerified } = accounts.publicView(request.account)
    return ok({
      canOrder: !!(email && emailVerified),
      plans: allowances.orderablePlans().map(p => ({ planId: p.planId, name: p.name, price: p.webPrice, memoryMb: p.memoryMb, cpuCores: p.cpuCores, diskGb: p.diskGb })),
      orders: allowances.ordersFor(accountId).slice(0, 20).map(({ orderId, planId, price, status, createdAt, reason }) => ({ orderId, planId, price, status, createdAt, reason: reason || null })),
      allowances: allowances.forAccount(accountId).map((a) => {
        const { allowanceId, planName, status, periodEnd, graceEndsAt, autoRenew, unpaid } = allowances.view(a)
        return { allowanceId, planName, status, periodEnd, graceEndsAt, autoRenew, paymentDue: unpaid > 0, hasServer: hasServer(a.deviceId) }
      })
    })
  })

  app.post('/api/panel/orders', limited(5, {
    schema: { body: { type: 'object', required: ['planId'], properties: { planId: { type: 'string', maxLength: 40 }, message: { type: 'string', maxLength: 300 } } } }
  }), async (request, reply) => {
    try {
      const o = allowances.placeOrder(request.account.accountId, request.body)
      note(request, 'order.place', o.planId)
      return ok({ orderId: o.orderId })
    } catch (err) { return fail(reply, err) }
  })

  app.delete('/api/panel/orders/:id', limited(10), async (request, reply) => {
    try {
      allowances.cancelOrder(request.account.accountId, request.params.id)
      note(request, 'order.cancel', request.params.id)
      return ok({ cancelled: true })
    } catch (err) { return fail(reply, err) }
  })

  app.post('/api/panel/allowances/:id/create', limited(3), async (request, reply) => {
    const a = allowances.get(request.params.id)
    if (!a || a.accountId !== request.account.accountId) return reply.code(404).send({ success: false, error: 'Plan not found' })
    if (!['active', 'grace'].includes(allowances.statusOf(a))) return reply.code(400).send({ success: false, error: 'This plan has ended' })
    try {
      const { uuid } = await persistedLabs.provisionPersistedLab(a.deviceId, crypto.randomUUID(), request.ip)
      note(request, 'server.create', uuid)
      return ok({ uuid })
    } catch (err) {
      request.log.error({ err }, 'web server creation failed')
      outbound.alert({ title: 'ServerKit Labs: a server could not be created', message: `${request.account.email}: ${err.message}` })
      return fail(reply, new Error('The server could not be created. We have been told; try again in a few minutes.'))
    }
  })
}
