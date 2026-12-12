'use strict'

// Servers given to a registered user directly, without the app or Google Play:
// cash in hand, an order placed on the web panel, or a goodwill server.
//
// Each allowance owns one internal "web device" id on the account. While the
// allowance is running that id is in settings.subscriberDeviceIds, so creating,
// sizing, backing up and closing its server all work exactly as for an app
// subscriber: when it stops running, the reclaim sweep stops the server, keeps
// it for settings.reclaimGraceDays and then deletes it.
//
// A period is paid for in advance. With auto renew on, a new period starts by
// itself and is counted as unpaid until the operator marks it paid. With auto
// renew off, the server keeps running for graceDays after the period ends.
//
// An order is a user asking for a plan. Approving it (today by the operator,
// later by a payment provider) creates the allowance.

const crypto = require('crypto')
const { createCollection } = require('./collection')
const { isDegraded } = require('../json-store')
const accounts = require('./accounts')
const plans = require('./plans')
const notifications = require('./notifications')
const outbound = require('./outbound')

let allowances = createCollection('allowances.json')
let orders = createCollection('orders.json')
function _reset () { allowances = createCollection('allowances.json'); orders = createCollection('orders.json') }

const DAY = 86_400_000
const DEFAULT_PERIOD_DAYS = 30
const DEFAULT_GRACE_DAYS = 7
const MAX_PENDING_ORDERS = 3

const date = (ms) => new Date(ms).toISOString().slice(0, 10)

function whole (value, fallback, min, max, what) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${what} must be a whole number from ${min} to ${max}`)
  return n
}

function serverPlan (planId) {
  const plan = plans.get(planId)
  if (!plan || !plan.active || plan.kind !== 'server') throw new Error('That plan is not available')
  return plan
}

const graceEndsAt = (a) => a.periodEnd + a.graceDays * DAY

function statusOf (a, now = Date.now()) {
  if (a.endedAt) return 'ended'
  if (a.autoRenew || now < a.periodEnd) return 'active'
  return now < graceEndsAt(a) ? 'grace' : 'expired'
}

const isLive = (a, now) => ['active', 'grace'].includes(statusOf(a, now))

function view (a, now = Date.now()) {
  return {
    allowanceId: a.allowanceId,
    accountId: a.accountId,
    deviceId: a.deviceId,
    planId: a.planId,
    planName: (plans.get(a.planId) || {}).name || a.planId,
    days: a.days,
    autoRenew: a.autoRenew,
    graceDays: a.graceDays,
    periodEnd: a.periodEnd,
    graceEndsAt: graceEndsAt(a),
    unpaid: a.unpaid,
    note: a.note,
    createdAt: a.createdAt,
    status: statusOf(a, now)
  }
}

const get = (id) => allowances.get(id)
const forAccount = (accountId) => allowances.filter(a => a.accountId === accountId).sort((x, y) => x.createdAt - y.createdAt)
const forDevice = (deviceId) => allowances.find(a => a.deviceId === deviceId)

function must (id) {
  const a = allowances.get(id)
  if (!a) throw new Error('Allowance not found')
  return a
}

function save (a, event, now = Date.now()) {
  a.history = [...(a.history || []), { at: now, event }].slice(-50)
  return allowances.set(a.allowanceId, a)
}

function create ({ accountId, planId, days, autoRenew = false, graceDays, note = '', paid = true }, by, now = Date.now()) {
  const account = accounts.getById(accountId)
  if (!account) throw new Error('Account not found')
  serverPlan(planId)
  const period = whole(days, DEFAULT_PERIOD_DAYS, 1, 366, 'days')
  const a = {
    allowanceId: crypto.randomUUID(),
    accountId,
    deviceId: `web-${crypto.randomUUID()}`,
    planId,
    days: period,
    autoRenew: !!autoRenew,
    graceDays: whole(graceDays, DEFAULT_GRACE_DAYS, 0, 90, 'grace days'),
    periodEnd: now + period * DAY,
    unpaid: paid ? 0 : 1,
    note: String(note || '').slice(0, 300),
    createdAt: now,
    createdBy: by,
    endedAt: null,
    lastStatus: 'active'
  }
  account.deviceIds = [...account.deviceIds, a.deviceId]
  accounts.save(account)
  save(a, `given by ${by}`, now)
  notifications.add(accountId, { type: 'server_given', title: 'Your server is ready to create', body: `Your ${(plans.get(planId) || {}).name} plan runs until ${date(a.periodEnd)}. Open the overview page to create your server.`, dedupeKey: `given-${a.allowanceId}` })
  return a
}

function markPaid (id, by) {
  const a = must(id)
  if (!a.unpaid) throw new Error('Nothing is waiting for payment')
  a.unpaid -= 1
  return save(a, `marked paid by ${by}`)
}

// One more paid period, added to what is left.
function extend (id, by, now = Date.now()) {
  const a = must(id)
  a.periodEnd = Math.max(a.periodEnd, now) + a.days * DAY
  a.endedAt = null
  a.lastStatus = 'active'
  return save(a, `extended by ${by}`, now)
}

function setAutoRenew (id, on, by, now = Date.now()) {
  const a = must(id)
  if (a.endedAt) throw new Error('This allowance was ended. Extend it first.')
  // Turned on after it ran out: a new period starts today, not in the past.
  if (on && !a.autoRenew && graceEndsAt(a) <= now) { a.periodEnd = now + a.days * DAY; a.unpaid += 1 }
  a.autoRenew = !!on
  return save(a, `auto renew ${on ? 'on' : 'off'} by ${by}`, now)
}

function end (id, by, now = Date.now()) {
  const a = must(id)
  a.endedAt = now
  a.autoRenew = false
  return save(a, `ended by ${by}`, now)
}

// Brings settings.subscriberDeviceIds in line. Only ids made here are touched.
// Returns true when the caller has to save settings.
function apply (settings, now = Date.now()) {
  if (isDegraded(allowances.file)) return false
  let changed = false
  for (const a of allowances.all()) {
    const listed = settings.subscriberDeviceIds.includes(a.deviceId)
    if (isLive(a, now) && !listed) { settings.subscriberDeviceIds.push(a.deviceId); changed = true }
    if (!isLive(a, now) && listed) { settings.subscriberDeviceIds = settings.subscriberDeviceIds.filter(d => d !== a.deviceId); changed = true }
  }
  return changed
}

// Renews, notices what ran out, and tells the user and the operator once.
function tick (settings, now = Date.now()) {
  if (isDegraded(allowances.file)) return false
  for (const a of allowances.all()) {
    const account = accounts.getById(a.accountId)
    if (!account) {
      if (!a.endedAt) { a.endedAt = now; a.autoRenew = false; save(a, 'account removed', now) }
      continue
    }
    const who = account.email || account.accountId.slice(0, 8)
    const planName = (plans.get(a.planId) || {}).name || a.planId

    if (a.autoRenew && !a.endedAt && a.periodEnd <= now && account.status !== 'deletion_requested') {
      while (a.periodEnd <= now) a.periodEnd += a.days * DAY
      a.unpaid += 1
      save(a, 'renewed automatically', now)
      outbound.alert({ title: 'ServerKit Labs: collect a payment', message: `${who}: ${planName} renewed until ${date(a.periodEnd)}. ${a.unpaid} period(s) not marked paid.`, level: 'info' })
    }

    const status = statusOf(a, now)
    if (status === a.lastStatus) continue
    a.lastStatus = status
    save(a, status, now)
    if (status === 'grace') {
      notifications.add(a.accountId, { type: 'plan_grace', title: 'Your plan period has ended', body: `Renew before ${date(graceEndsAt(a))} to keep your server running.`, dedupeKey: `grace-${a.allowanceId}-${a.periodEnd}` })
      outbound.alert({ title: 'ServerKit Labs: plan in grace period', message: `${who}: ${planName} ran out. Server stops on ${date(graceEndsAt(a))} unless extended.` })
    }
    if (status === 'expired') {
      notifications.add(a.accountId, { type: 'plan_ended', title: 'Your plan has ended', body: 'Your server is being stopped. Its data is kept for a while: renew to get it back.', dedupeKey: `ended-${a.allowanceId}-${a.periodEnd}` })
      outbound.alert({ title: 'ServerKit Labs: plan ended', message: `${who}: ${planName} ended. The server is stopped and later deleted unless extended.` })
    }
  }
  return apply(settings, now)
}

// ── Orders ─────────────────────────────────────────────────────────────

const orderablePlans = () => plans.list().filter(p => p.active && p.kind === 'server' && p.webPrice)

const ordersFor = (accountId) => orders.filter(o => o.accountId === accountId).sort((a, b) => b.createdAt - a.createdAt)
const pendingOrders = () => orders.filter(o => o.status === 'pending' && accounts.getById(o.accountId)).sort((a, b) => a.createdAt - b.createdAt)

function placeOrder (accountId, { planId, message = '' }, now = Date.now()) {
  const account = accounts.getById(accountId)
  if (!account) throw new Error('Account not found')
  if (!account.email || !account.emailVerified) throw new Error('Connect an email to your account before ordering')
  const plan = orderablePlans().find(p => p.planId === planId)
  if (!plan) throw new Error('That plan cannot be ordered')
  if (ordersFor(accountId).filter(o => o.status === 'pending').length >= MAX_PENDING_ORDERS) throw new Error('You already have orders waiting. Cancel one first.')
  const order = { orderId: crypto.randomUUID(), accountId, planId, price: plan.webPrice, method: 'manual', message: String(message || '').trim().slice(0, 300), status: 'pending', createdAt: now }
  orders.set(order.orderId, order)
  outbound.alert({ title: 'ServerKit Labs: new order 🛒', message: `${account.email} ordered ${plan.name} (${plan.webPrice}).${order.message ? `\n${order.message}` : ''}`, level: 'info' })
  return order
}

function pendingOrder (orderId) {
  const o = orders.get(orderId)
  if (!o || o.status !== 'pending') throw new Error('That order is not waiting')
  return o
}

function cancelOrder (accountId, orderId) {
  const o = pendingOrder(orderId)
  if (o.accountId !== accountId) throw new Error('That order is not waiting')
  o.status = 'cancelled'
  return orders.set(orderId, o)
}

// The one place an order turns into a server, whoever took the money.
function approveOrder (orderId, terms, by, now = Date.now()) {
  const o = pendingOrder(orderId)
  const a = create({ ...terms, accountId: o.accountId, planId: o.planId, note: `order ${o.orderId.slice(0, 8)}` }, by, now)
  Object.assign(o, { status: 'approved', decidedAt: now, decidedBy: by, allowanceId: a.allowanceId })
  orders.set(orderId, o)
  return a
}

function rejectOrder (orderId, reason, by, now = Date.now()) {
  const o = pendingOrder(orderId)
  Object.assign(o, { status: 'rejected', decidedAt: now, decidedBy: by, reason: String(reason || '').trim().slice(0, 300) })
  orders.set(orderId, o)
  notifications.add(o.accountId, { type: 'order_rejected', title: 'Your order was not accepted', body: o.reason || 'Open a support ticket if you have questions.', dedupeKey: `rej-${orderId}` })
  return o
}

accounts.onMerge((from, to) => {
  for (const a of forAccount(from)) { a.accountId = to; allowances.set(a.allowanceId, a) }
  for (const o of ordersFor(from)) { o.accountId = to; orders.set(o.orderId, o) }
})

// A server made for an allowance is sized by the allowance's own plan.
plans.setDevicePlan((deviceId) => {
  const a = forDevice(deviceId)
  return a ? plans.get(a.planId) : null
})

module.exports = {
  _reset, DAY, statusOf, view, get, forAccount, forDevice, create, markPaid, extend, setAutoRenew, end, apply, tick,
  orderablePlans, ordersFor, pendingOrders, placeOrder, cancelOrder, approveOrder, rejectOrder
}
