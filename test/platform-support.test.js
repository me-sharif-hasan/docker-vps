'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

process.env.LABS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supp-'))
process.env.JWT_SECRET = 'test-secret'
const notifications = require('../lib/platform/notifications')
const tickets = require('../lib/platform/tickets')
const billing = require('../lib/platform/billing')
const admins = require('../lib/platform/admins')
const outbound = require('../lib/platform/outbound')
const totp = require('../lib/totp')

test.beforeEach(() => {
  for (const f of fs.readdirSync(process.env.LABS_DATA_DIR)) fs.rmSync(path.join(process.env.LABS_DATA_DIR, f), { force: true })
  notifications._reset(); tickets._reset(); billing._reset(); admins._reset()
  delete process.env.MAIL_WEBHOOK_URL; delete process.env.ALERT_WEBHOOK_URL
  outbound._setFetch(null)
})

// ── notifications ────────────────────────────────────────────────────
test('notifications: dedupe, unread count, mark read, only mine', () => {
  assert.ok(notifications.add('a', { type: 'backup', title: 'Backup failed', body: 'x', dedupeKey: 'bf-1' }))
  assert.equal(notifications.add('a', { type: 'backup', title: 'Backup failed', body: 'x', dedupeKey: 'bf-1' }), null)
  assert.ok(notifications.add('a', { type: 'backup', title: 'Backup failed', body: 'x', dedupeKey: 'bf-2' }))
  notifications.add('b', { type: 'x', title: 'other', body: 'y' })
  assert.equal(notifications.unreadCount('a'), 2)
  assert.equal(notifications.markRead('b', notifications.list('a')[0].id), 0) // not b's
  assert.equal(notifications.markRead('a'), 2)
  assert.equal(notifications.unreadCount('a'), 0)
})

test('notifications: per-account cap drops the oldest', () => {
  for (let i = 0; i < 205; i++) notifications.add('a', { type: 't', title: `n${i}`, body: 'b' })
  assert.equal(notifications.list('a', 1000).length, 200)
})

test('announcements: validation, expiry', () => {
  assert.throws(() => notifications.announce({ title: '', body: 'x' }, 'adm'), /required/)
  assert.throws(() => notifications.announce({ title: 't', body: 'b', level: 'loud' }, 'adm'), /level/)
  notifications.announce({ title: 'Maintenance', body: 'Tonight', level: 'maintenance', expiresAt: Date.now() + 1000 }, 'adm')
  notifications.announce({ title: 'Old', body: 'gone', expiresAt: Date.now() - 1000 }, 'adm')
  assert.deepEqual(notifications.activeAnnouncements().map(a => a.title), ['Maintenance'])
})

// ── tickets ──────────────────────────────────────────────────────────
test('tickets: open, reply, user reply reopens, close, cap, empty rejected', () => {
  const t = tickets.open('a', { subject: 'Help', body: 'my server is slow' })
  assert.equal(t.messages.length, 1)
  assert.throws(() => tickets.reply(t.ticketId, 'user', '   '), /empty/)
  tickets.reply(t.ticketId, 'admin', 'looking', 'adm1')
  tickets.setStatus(t.ticketId, 'closed')
  assert.equal(tickets.reply(t.ticketId, 'user', 'still slow').status, 'open')
  for (let i = 0; i < 4; i++) tickets.open('a', { subject: `s${i}`, body: 'b' })
  assert.throws(() => tickets.open('a', { subject: 'one too many', body: 'b' }), /5 open/)
  assert.equal(tickets.forAccount('zzz').length, 0)
})

// ── billing ──────────────────────────────────────────────────────────
test('billing: ledger shows token tail only, never the whole token', () => {
  const store = { all: () => [{ deviceId: 'd', kind: 'subscription', productId: 'serverkit_pro_plus', purchaseToken: 'SECRET-TOKEN-abcdef', verifiedAt: 1, active: true, expiryTimeMillis: Date.now() + 1e6 }] }
  const rows = billing.ledger(store)
  assert.equal(rows[0].tokenTail, 'abcdef')
  assert.ok(!JSON.stringify(rows).includes('SECRET-TOKEN'))
  assert.equal(rows[0].status, 'active')
  store.all = () => [{ deviceId: 'd', kind: 'subscription', purchaseToken: 'x', active: true, expiryTimeMillis: 5 }]
  assert.equal(billing.ledger(store, 10)[0].status, 'expired')
})

test('billing: a grant needs a reason, sane days, and is applied then expires without touching manual entries', () => {
  assert.throws(() => billing.createGrant({ deviceId: 'd', days: 30, reason: 'x' }, 'adm'), /reason/)
  assert.throws(() => billing.createGrant({ deviceId: 'd', days: 0, reason: 'goodwill credit' }, 'adm'), /days/)
  assert.throws(() => billing.createGrant({ deviceId: 'd', days: 999, reason: 'goodwill credit' }, 'adm'), /days/)
  const settings = { subscriberDeviceIds: ['manual-device'] }
  const now = 1_000_000
  const g = billing.createGrant({ deviceId: 'granted', days: 2, reason: 'goodwill credit' }, 'adm', now)
  assert.deepEqual(billing.reconcile(settings, now + 1), { added: ['granted'], removed: [] })
  assert.deepEqual(settings.subscriberDeviceIds.sort(), ['granted', 'manual-device'])
  assert.deepEqual(billing.reconcile(settings, now + 3 * 86400000), { added: [], removed: ['granted'] })
  assert.deepEqual(settings.subscriberDeviceIds, ['manual-device'])
  assert.ok(g.grantId)
})

test('billing: revoking a grant removes the entitlement; an admin-listed device is never removed', () => {
  const settings = { subscriberDeviceIds: ['both'] }
  const g = billing.createGrant({ deviceId: 'both', days: 5, reason: 'goodwill credit' }, 'adm', 0)
  billing.reconcile(settings, 1) // already in list by hand: grant not applied
  billing.revoke(g.grantId, 2)
  billing.reconcile(settings, 3)
  assert.deepEqual(settings.subscriberDeviceIds, ['both'])
})

// ── admins ───────────────────────────────────────────────────────────
const PW = 'correct horse battery'

test('admins: create validates; password hashed with scrypt; login returns a working token', () => {
  assert.throws(() => admins.create({ username: 'x', password: PW, role: 'owner' }), /Username/)
  assert.throws(() => admins.create({ username: 'alice', password: 'short', role: 'owner' }), /12 characters/)
  assert.throws(() => admins.create({ username: 'alice', password: PW, role: 'god' }), /Role/)
  admins.create({ username: 'Alice', password: PW, role: 'owner' })
  assert.throws(() => admins.create({ username: 'alice', password: PW, role: 'owner' }), /taken/)
  assert.ok(!fs.readFileSync(path.join(process.env.LABS_DATA_DIR, 'admins.json'), 'utf8').includes(PW))
  const { token } = admins.login('alice', PW)
  assert.equal(admins.verifyToken(token).role, 'owner')
})

test('admins: wrong password / unknown user give the same vague error; lockout after 5 fails', () => {
  admins.create({ username: 'alice', password: PW, role: 'owner' })
  const msgs = new Set()
  for (const [u, p] of [['alice', 'wrong-password-1'], ['nobody', PW]]) {
    try { admins.login(u, p) } catch (e) { msgs.add(e.message) }
  }
  assert.equal(msgs.size, 1)
  // one failed attempt already happened above; 3 more = 4, the 5th locks
  for (let i = 0; i < 3; i++) assert.throws(() => admins.login('alice', 'bad-bad-bad-bad'), /Wrong/)
  assert.throws(() => admins.login('alice', 'bad-bad-bad-bad'), /Wrong/) // 5th fail -> locked
  assert.throws(() => admins.login('alice', PW), /Too many/)
  assert.doesNotThrow(() => admins.login('alice', PW, null, Date.now() + 16 * 60 * 1000))
})

test('admins: 2FA - code required, wrong code refused, replay refused', () => {
  const a = admins.create({ username: 'alice', password: PW, role: 'owner' })
  const { secret } = admins.beginTotp(a.adminId)
  const t0 = 1_700_000_000_000
  admins.confirmTotp(a.adminId, totp.code(secret, t0), t0)
  assert.deepEqual(admins.login('alice', PW, null, t0 + 60000), { needsTotp: true })
  assert.throws(() => admins.login('alice', PW, '000000', t0 + 60000), /Wrong/)
  const good = totp.code(secret, t0 + 120000)
  assert.ok(admins.login('alice', PW, good, t0 + 120000).token)
  assert.throws(() => admins.login('alice', PW, good, t0 + 120000), /Wrong/) // replay
})

test('admins: roles rank; cannot demote/disable/delete the last owner; changes sign out old tokens', () => {
  const owner = admins.create({ username: 'owner1', password: PW, role: 'owner' })
  const viewer = admins.create({ username: 'view1', password: PW, role: 'viewer' })
  assert.equal(admins.hasRole({ role: 'support' }, 'viewer'), true)
  assert.equal(admins.hasRole({ role: 'support' }, 'owner'), false)
  assert.equal(admins.hasRole({ role: 'viewer' }, 'support'), false)
  assert.throws(() => admins.update(owner.adminId, { role: 'viewer' }), /one active owner/)
  assert.throws(() => admins.update(owner.adminId, { disabled: true }), /one active owner/)
  assert.throws(() => admins.remove(owner.adminId), /one active owner/)
  const { token } = admins.login('view1', PW)
  admins.update(viewer.adminId, { role: 'support' })
  assert.throws(() => admins.verifyToken(token), /no longer valid/)
  const second = admins.create({ username: 'owner2', password: PW, role: 'owner' })
  assert.doesNotThrow(() => admins.update(owner.adminId, { role: 'support' }))
  assert.ok(second.adminId)
})

test('admins: a disabled admin cannot log in; an app panel token cannot pass as an admin token', () => {
  const a = admins.create({ username: 'alice', password: PW, role: 'owner' })
  admins.create({ username: 'bob', password: PW, role: 'owner' })
  admins.update(a.adminId, { disabled: true })
  assert.throws(() => admins.login('alice', PW), /Wrong/)
  const jwt = require('jsonwebtoken')
  const forged = jwt.sign({ aid: a.adminId, role: 'owner', v: 0 }, process.env.JWT_SECRET)
  assert.throws(() => admins.verifyToken(forged))
})

// ── outbound ─────────────────────────────────────────────────────────
test('outbound: mail refuses when unconfigured; posts JSON with bearer when configured', async () => {
  await assert.rejects(() => outbound.sendMail({ to: 'a@b.co', subject: 's', text: 't' }), /not configured/)
  process.env.MAIL_WEBHOOK_URL = 'https://mail.example/send'; process.env.MAIL_WEBHOOK_TOKEN = 'tok'
  let seen
  outbound._setFetch(async (url, opts) => { seen = { url, opts }; return { ok: true } })
  await outbound.sendMail({ to: 'a@b.co', subject: 's', text: 't' })
  assert.equal(seen.url, 'https://mail.example/send')
  assert.equal(seen.opts.headers.Authorization, 'Bearer tok')
  assert.deepEqual(JSON.parse(seen.opts.body), { to: 'a@b.co', subject: 's', text: 't' })
  outbound._setFetch(async () => ({ ok: false, status: 500 }))
  await assert.rejects(() => outbound.sendMail({ to: 'a@b.co', subject: 's', text: 't' }), /500/)
})

test('outbound: alert never throws, reports why it did not send', async () => {
  assert.deepEqual(await outbound.alert({ title: 't', message: 'm' }), { sent: false, reason: 'not configured' })
  process.env.ALERT_WEBHOOK_URL = 'https://push.example'
  outbound._setFetch(async () => { throw new Error('network down') })
  const r = await outbound.alert({ title: 't', message: 'm' })
  assert.equal(r.sent, false); assert.match(r.reason, /network down/)
})
