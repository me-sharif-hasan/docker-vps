'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Fastify = require('fastify')

process.env.JWT_SECRET = 'test-secret'
process.env.ADMIN_KEY = 'legacy-admin-key'
const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {} }

const lifecycle = require('../lib/persisted-lab-lifecycle')
const ops = []
lifecycle.suspendServer = async (u, by) => { ops.push(['suspend', u, by]); return { state: 'suspended' } }
lifecycle.unsuspendServer = (u) => { ops.push(['unsuspend', u]); return { state: 'stopped' } }
lifecycle.backupNow = async (u) => { ops.push(['backup', u]); return { key: 'k', sizeBytes: 1 } }

const persistedStore = require('../lib/persisted-lab-store')
const verifiedEntitlements = require('../lib/verified-entitlement-store')
const { sessions } = require('../lib/session-store')
const { settings } = require('../settings')
const admins = require('../lib/platform/admins')
const accounts = require('../lib/platform/accounts')
const plans = require('../lib/platform/plans')
const forwards = require('../lib/platform/forwards')
const domains = require('../lib/platform/domains')
const tickets = require('../lib/platform/tickets')
const notifications = require('../lib/platform/notifications')
const billing = require('../lib/platform/billing')
const abuseReports = require('../lib/platform/abuse-reports')
const audit = require('../lib/platform/audit')
const routes = require('../routes/admin-platform-routes')
const publicRoutes = require('../routes/public-platform-routes')

const PW = 'correct horse battery'
const SRV = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const KEY = { 'x-admin-key': 'legacy-admin-key' }

async function build () {
  const app = Fastify()
  await app.register(routes)
  await app.register(publicRoutes)
  return app
}
const j = (res) => res.json().data

function reset () {
  for (const f of fs.readdirSync(process.env.LABS_DATA_DIR)) { if (f !== 'audit.log') fs.rmSync(path.join(process.env.LABS_DATA_DIR, f), { force: true }) }
  admins._reset(); accounts._reset(); plans._reset(); forwards._reset(); domains._reset(); tickets._reset(); notifications._reset(); billing._reset(); abuseReports._reset()
  ops.length = 0; sessions.clear()
  delete process.env.DISABLE_ADMIN_KEY; delete process.env.INTERNAL_SECRET
  process.env.ADMIN_KEY = 'legacy-admin-key'
}
test.beforeEach(reset)
test.afterEach(() => {
  persistedStore.remove('dev-1')
  verifiedEntitlements.remove('dev-1')
  Object.assign(settings, { maintenanceMode: false, salesPaused: false, maxServers: null, blockedDomains: [], subscriberDeviceIds: settings.subscriberDeviceIds.filter(d => d !== 'dev-1' && d !== 'granted-dev') })
})

async function loginAs (app, username, role) {
  admins.create({ username, password: PW, role })
  const res = await app.inject({ method: 'POST', url: '/api/admin/auth/login', payload: { username, password: PW } })
  assert.equal(res.statusCode, 200, res.body)
  return { authorization: `Bearer ${j(res).token}` }
}

// ── auth ─────────────────────────────────────────────────────────────
test('no credentials: 401 everywhere; wrong key: 401; legacy key works as owner; ?key= is NOT accepted on new routes', async () => {
  const app = await build()
  for (const url of ['/api/admin/users', '/api/admin/fleet', '/api/admin/plans', '/api/admin/capacity', '/api/admin/audit']) {
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401, url)
  }
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/plans', headers: { 'x-admin-key': 'wrong' } })).statusCode, 401)
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/plans?key=legacy-admin-key' })).statusCode, 401)
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/plans', headers: KEY })).statusCode, 200)
})

test('new routes fail CLOSED when ADMIN_KEY is not set (the old guard is open in that case)', async () => {
  delete process.env.ADMIN_KEY
  const app = await build()
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/plans', headers: { 'x-admin-key': '' } })).statusCode, 401)
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/plans' })).statusCode, 401)
})

test('DISABLE_ADMIN_KEY turns the shared key off; named logins keep working', async () => {
  const app = await build()
  const h = await loginAs(app, 'alice', 'owner')
  process.env.DISABLE_ADMIN_KEY = '1'
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/plans', headers: KEY })).statusCode, 401)
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/plans', headers: h })).statusCode, 200)
})

test('bootstrap: only with the legacy key, only while there are no named admins, then closed', async () => {
  const app = await build()
  const body = { username: 'root', password: PW }
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/auth/bootstrap', payload: body })).statusCode, 401)
  const h = await loginAs(app, 'someone', 'owner') // creates a named admin, closing bootstrap
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/auth/bootstrap', headers: h, payload: body })).statusCode, 401) // session is not the key
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/auth/bootstrap', headers: KEY, payload: body })).statusCode, 409)
  admins._reset(); for (const f of fs.readdirSync(process.env.LABS_DATA_DIR)) if (f === 'admins.json') fs.rmSync(path.join(process.env.LABS_DATA_DIR, f)); admins._reset()
  const ok = await app.inject({ method: 'POST', url: '/api/admin/auth/bootstrap', headers: KEY, payload: body })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.equal(j(ok).role, 'owner')
  assert.ok(!ok.body.includes('passwordHash') && !ok.body.includes(PW))
})

test('login failure is vague; success is audited under the admin name', async () => {
  const app = await build()
  admins.create({ username: 'alice', password: PW, role: 'owner' })
  const bad = await app.inject({ method: 'POST', url: '/api/admin/auth/login', payload: { username: 'alice', password: 'wrong-wrong-wrong' } })
  assert.equal(bad.statusCode, 401); assert.match(bad.json().error, /Wrong username, password or code/)
  await app.inject({ method: 'POST', url: '/api/admin/auth/login', payload: { username: 'alice', password: PW } })
  assert.ok(audit.recent(20).some(e => e.action === 'admin.login' && e.actor.id === 'alice'))
})

// ── roles ────────────────────────────────────────────────────────────
test('viewer reads but cannot change; support can suspend but not edit plans; owner can do both', async () => {
  const app = await build()
  const v = await loginAs(app, 'vera', 'viewer'); const s = await loginAs(app, 'sam', 'support'); const o = await loginAs(app, 'olga', 'owner')
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/users', headers: v })).statusCode, 200)
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/fleet/${SRV}/suspend`, headers: v })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/fleet/${SRV}/suspend`, headers: s })).statusCode, 200)
  assert.deepEqual(ops[0], ['suspend', SRV, 'sam'])
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/admin/plans/app-server-1', headers: s, payload: { memoryMb: 2048 } })).statusCode, 403)
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/admin/plans/app-server-1', headers: o, payload: { memoryMb: 2048 } })).statusCode, 200)
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/admins', headers: s })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/ops/settings', headers: s, payload: { maintenanceMode: true } })).statusCode, 403)
})

test('every admin change is audited under the admin\'s own name, and the chain verifies', async () => {
  const app = await build()
  const o = await loginAs(app, 'olga', 'owner')
  await app.inject({ method: 'PATCH', url: '/api/admin/plans/app-server-1', headers: o, payload: { maxPorts: 7 } })
  await app.inject({ method: 'POST', url: '/api/admin/ops/settings', headers: o, payload: { salesPaused: true } })
  const entries = audit.recent(50)
  assert.ok(entries.some(e => e.action === 'admin.plan.update' && e.actor.id === 'olga'))
  assert.ok(entries.some(e => e.action === 'admin.settings.update' && e.actor.id === 'olga'))
  const v = await app.inject({ method: 'GET', url: '/api/admin/audit/verify', headers: o })
  assert.equal(j(v).ok, true)
})

test('admins: cannot remove the last owner through the API; password never returned', async () => {
  const app = await build()
  const o = await loginAs(app, 'olga', 'owner')
  const list = await app.inject({ method: 'GET', url: '/api/admin/admins', headers: o })
  assert.ok(!list.body.includes('passwordHash') && !list.body.includes('scrypt'))
  const me = j(list)[0]
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/admin/admins/${me.adminId}`, headers: o })).statusCode, 400)
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/admin/admins/${me.adminId}`, headers: o, payload: { role: 'viewer' } })).statusCode, 400)
})

// ── users / fleet ────────────────────────────────────────────────────
function seedUser () {
  const acc = accounts.ensureForDevice('dev-1', 'PURCHASE-TOKEN-XYZ')
  persistedStore.set('dev-1', { deviceId: 'dev-1', uuid: SRV, containerId: 'secret-cid', sshPort: 32600, projectId: 61100, publicKey: 'pub', privateKey: 'PRIVSECRET', state: 'running', createdAt: Date.now(), lastSeenAt: Date.now() })
  verifiedEntitlements.set('dev-1', { kind: 'subscription', productId: 'serverkit_pro_plus', purchaseToken: 'PURCHASE-TOKEN-XYZ', verifiedAt: Date.now(), active: true })
  tickets.open(acc.accountId, { subject: 'Hi', body: 'help please' })
  return acc
}

test('users: search by account id, device, server uuid; detail shows servers, purchases, tickets; no secrets', async () => {
  const app = await build()
  const acc = seedUser()
  for (const q of [acc.accountId.slice(0, 8), 'dev-1', SRV.slice(0, 8)]) {
    assert.equal(j(await app.inject({ method: 'GET', url: `/api/admin/users?q=${q}`, headers: KEY })).length, 1, q)
  }
  assert.equal(j(await app.inject({ method: 'GET', url: '/api/admin/users?q=zzzzzz', headers: KEY })).length, 0)
  const detail = await app.inject({ method: 'GET', url: `/api/admin/users/${acc.accountId}`, headers: KEY })
  const d = j(detail)
  assert.equal(d.servers.length, 1); assert.equal(d.purchases.length, 1); assert.equal(d.tickets.length, 1)
  assert.equal(d.purchases[0].tokenTail, 'EN-XYZ') // last 6 characters only
  for (const leak of ['PRIVSECRET', 'secret-cid', 'PURCHASE-TOKEN-XYZ', 'purchaseTokenHashes', 'passwordHash']) assert.ok(!detail.body.includes(leak), leak)
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/users/nope', headers: KEY })).statusCode, 404)
})

test('fleet lists saved servers and labs without keys; actions call the lifecycle', async () => {
  const app = await build()
  seedUser()
  sessions.set('lab-1', { uuid: 'lab-1', deviceId: 'x', sshPort: 32001, createdAt: 1, expiresAt: Date.now() + 5000, privateKey: 'LABSECRET' })
  const res = await app.inject({ method: 'GET', url: '/api/admin/fleet', headers: KEY })
  assert.equal(j(res).servers.length, 1); assert.equal(j(res).labs.length, 1)
  for (const leak of ['PRIVSECRET', 'LABSECRET', 'secret-cid', 'privateKey']) assert.ok(!res.body.includes(leak), leak)
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/fleet/${SRV}/backup`, headers: KEY })).statusCode, 200)
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/fleet/${SRV}/unsuspend`, headers: KEY })).statusCode, 200)
  assert.deepEqual(ops.map(o => o[0]), ['backup', 'unsuspend'])
})

test('a failing action surfaces its message with the right status', async () => {
  const app = await build()
  lifecycle.suspendServer = async () => { throw new Error('Session not found') }
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/fleet/${SRV}/suspend`, headers: KEY })).statusCode, 404)
  lifecycle.suspendServer = async () => { throw new Error('boom') }
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/fleet/${SRV}/suspend`, headers: KEY })).statusCode, 400)
  lifecycle.suspendServer = async (u, by) => { ops.push(['suspend', u, by]); return { state: 'suspended' } }
})

// ── plans / billing ──────────────────────────────────────────────────
test('plans CRUD through the API with validation', async () => {
  const app = await build()
  const base = { planId: 'big', name: 'Big', memoryMb: 4096, cpuCores: 2, diskGb: 50, maxPorts: 10, backupRetention: 5 }
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/plans', headers: KEY, payload: { ...base, memoryMb: 1 } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/plans', headers: KEY, payload: base })).statusCode, 200)
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/admin/plans/free-lab', headers: KEY })).statusCode, 400)
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/admin/plans/big', headers: KEY })).statusCode, 200)
})

test('grants: reason required; creating applies the entitlement, revoking removes it', async () => {
  const app = await build()
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/billing/grants', headers: KEY, payload: { deviceId: 'granted-dev', days: 5, reason: 'x' } })).statusCode, 400)
  const g = j(await app.inject({ method: 'POST', url: '/api/admin/billing/grants', headers: KEY, payload: { deviceId: 'granted-dev', days: 5, reason: 'goodwill after outage' } }))
  assert.ok(settings.subscriberDeviceIds.includes('granted-dev'))
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/billing/grants/${g.grantId}/revoke`, headers: KEY })).statusCode, 200)
  assert.ok(!settings.subscriberDeviceIds.includes('granted-dev'))
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/billing/grants/nope/revoke', headers: KEY })).statusCode, 404)
})

test('billing ledger never exposes a whole purchase token', async () => {
  const app = await build(); seedUser()
  const res = await app.inject({ method: 'GET', url: '/api/admin/billing/ledger', headers: KEY })
  assert.equal(j(res).length, 1)
  assert.ok(!res.body.includes('PURCHASE-TOKEN-XYZ'))
})

// ── capacity / backups ───────────────────────────────────────────────
test('capacity: counts allocation against the host and says it is allocation, not usage', async () => {
  const app = await build(); seedUser()
  const d = j(await app.inject({ method: 'GET', url: '/api/admin/capacity', headers: KEY }))
  assert.equal(d.savedServers, 1); assert.equal(d.runningSaved, 1)
  assert.ok(d.hostMemoryMb > 0); assert.ok(d.allocatedMemoryMb >= 200)
  assert.match(d.note, /ALLOCATED/)
})

test('backups overview classifies never / ok / failing / stale', async () => {
  const app = await build()
  const base = { containerId: 'c', sshPort: 1, projectId: 1, publicKey: 'p', privateKey: 'k', state: 'running', createdAt: 1, lastSeenAt: 1 }
  persistedStore.set('dev-1', { ...base, deviceId: 'dev-1', uuid: 'u-never' })
  persistedStore.set('dev-2', { ...base, deviceId: 'dev-2', uuid: 'u-ok', lastBackupAt: Date.now() })
  persistedStore.set('dev-3', { ...base, deviceId: 'dev-3', uuid: 'u-fail', lastBackupError: 'x', lastBackupAt: Date.now() })
  persistedStore.set('dev-4', { ...base, deviceId: 'dev-4', uuid: 'u-stale', lastBackupAt: Date.now() - 10 * 86400000 })
  try {
    const rows = j(await app.inject({ method: 'GET', url: '/api/admin/backups', headers: KEY })).rows
    const by = Object.fromEntries(rows.map(r => [r.uuid, r.status]))
    assert.deepEqual(by, { 'u-never': 'never', 'u-ok': 'ok', 'u-fail': 'failing', 'u-stale': 'stale' })
  } finally { for (const d of ['dev-2', 'dev-3', 'dev-4']) persistedStore.remove(d) }
})

// ── abuse / udp / domains ────────────────────────────────────────────
test('UDP: request -> admin decides -> revoke', async () => {
  const app = await build()
  forwards.requestUdp(SRV, 'acc', 'A game server for friends')
  assert.equal(j(await app.inject({ method: 'GET', url: '/api/admin/abuse', headers: KEY })).udpRequests.length, 1)
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/udp/${SRV}/decision`, headers: KEY, payload: { decision: 'maybe' } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/udp/${SRV}/decision`, headers: KEY, payload: { decision: 'approved' } })).statusCode, 200)
  assert.equal(forwards.isUdpApproved(SRV), true)
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/udp/${SRV}/revoke`, headers: KEY, payload: { note: 'abuse' } })).statusCode, 200)
  assert.equal(forwards.isUdpApproved(SRV), false)
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/udp/nope/revoke', headers: KEY })).statusCode, 404)
})

test('abuse reports: public submit (validated) -> admin resolves', async () => {
  const app = await build()
  assert.equal((await app.inject({ method: 'POST', url: '/api/public/abuse-report', payload: { target: 'x.example', details: 'short' } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: '/api/public/abuse-report', payload: { target: 'phish.example.com', details: 'This site pretends to be a bank login.' } })).statusCode, 200)
  const list = j(await app.inject({ method: 'GET', url: '/api/admin/abuse', headers: KEY })).reports
  assert.equal(list.length, 1)
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/abuse/reports/${list[0].reportId}/resolve`, headers: KEY, payload: { note: 'removed' } })).statusCode, 200)
})

test('domains: block name, takedown, unblock', async () => {
  const app = await build()
  const d = domains.add(SRV, 'acc', { hostname: 'shop.example.com' }, settings)
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/domains/block', headers: KEY, payload: { domain: 'not a domain' } })).statusCode, 400)
  await app.inject({ method: 'POST', url: '/api/admin/domains/block', headers: KEY, payload: { domain: 'example.com' } })
  const list = j(await app.inject({ method: 'GET', url: '/api/admin/domains', headers: KEY }))
  assert.equal(list.domains[0].blocked, true)
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/admin/domains/${d.domainId}`, headers: KEY })).statusCode, 200)
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/admin/domains/${d.domainId}`, headers: KEY })).statusCode, 404)
  await app.inject({ method: 'POST', url: '/api/admin/domains/unblock', headers: KEY, payload: { domain: 'example.com' } })
  assert.deepEqual(settings.blockedDomains, [])
})

// ── ops ──────────────────────────────────────────────────────────────
test('ops settings: validated; bad values change nothing', async () => {
  const app = await build()
  const post = (payload) => app.inject({ method: 'POST', url: '/api/admin/ops/settings', headers: KEY, payload })
  assert.equal((await post({ maintenanceMode: 'yes' })).statusCode, 400)
  assert.equal((await post({ backupRetention: 0 })).statusCode, 400)
  assert.equal((await post({ forwardPortStart: 50000, forwardPortEnd: 40000 })).statusCode, 400)
  assert.equal((await post({ sitesDomain: 'bad domain!' })).statusCode, 400)
  assert.equal((await post({ maxServers: 0 })).statusCode, 400)
  assert.equal(settings.maintenanceMode, false)
  assert.equal((await post({ maintenanceMode: true, maxServers: 25, backupRetention: 5 })).statusCode, 200)
  assert.equal(settings.maintenanceMode, true); assert.equal(settings.maxServers, 25); assert.equal(settings.backupRetention, 5)
  await post({ maxServers: null, backupRetention: 3 })
})

test('announcements show on the public status page and can be removed; ops shows health', async () => {
  const app = await build()
  const a = j(await app.inject({ method: 'POST', url: '/api/admin/ops/announcements', headers: KEY, payload: { title: 'Maintenance tonight', body: 'Short downtime', level: 'maintenance' } }))
  assert.equal(j(await app.inject({ method: 'GET', url: '/api/public/status' })).announcements.length, 1)
  assert.equal(j(await app.inject({ method: 'GET', url: '/api/admin/ops', headers: KEY })).health.problems.length >= 0, true)
  await app.inject({ method: 'DELETE', url: `/api/admin/ops/announcements/${a.id}`, headers: KEY })
  assert.equal(j(await app.inject({ method: 'GET', url: '/api/public/status' })).announcements.length, 0)
})

// ── tickets ──────────────────────────────────────────────────────────
test('admin reply to a ticket notifies the user; a closed status sticks', async () => {
  const app = await build()
  const acc = seedUser()
  const t = tickets.forAccount(acc.accountId)[0]
  const r = await app.inject({ method: 'POST', url: `/api/admin/tickets/${t.ticketId}/reply`, headers: KEY, payload: { body: 'We are looking' } })
  assert.equal(r.statusCode, 200)
  assert.ok(notifications.list(acc.accountId).some(n => n.type === 'ticket_reply'))
  assert.equal(j(await app.inject({ method: 'POST', url: `/api/admin/tickets/${t.ticketId}/status`, headers: KEY, payload: { status: 'closed' } })).status, 'closed')
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/tickets/${t.ticketId}/status`, headers: KEY, payload: { status: 'weird' } })).statusCode, 400)
})

// ── caddy ask ────────────────────────────────────────────────────────
test('caddy ask: disabled without INTERNAL_SECRET; needs the secret; only verified domains pass', async () => {
  const app = await build()
  const d = domains.add(SRV, 'acc', { hostname: 'app.example.com' }, settings)
  persistedStore.set('dev-1', { deviceId: 'dev-1', uuid: SRV, state: 'running', sshPort: 1 })
  assert.equal((await app.inject({ method: 'GET', url: '/internal/caddy/ask?domain=app.example.com' })).statusCode, 404)
  process.env.INTERNAL_SECRET = 's3cret'
  assert.equal((await app.inject({ method: 'GET', url: '/internal/caddy/ask?domain=app.example.com' })).statusCode, 404)
  assert.equal((await app.inject({ method: 'GET', url: '/internal/caddy/ask?domain=app.example.com&secret=wrong' })).statusCode, 404)
  assert.equal((await app.inject({ method: 'GET', url: '/internal/caddy/ask?domain=app.example.com&secret=s3cret' })).statusCode, 404) // unverified
  const dns = require('node:dns').promises; const orig = dns.resolveTxt
  const recs = domains.recordsFor(d, settings)
  dns.resolveTxt = async () => [[recs.ownership.value]]
  try { await domains.check(d, settings) } finally { dns.resolveTxt = orig }
  assert.equal((await app.inject({ method: 'GET', url: '/internal/caddy/ask?domain=app.example.com&secret=s3cret' })).statusCode, 200)
  assert.equal((await app.inject({ method: 'GET', url: '/internal/caddy/ask?domain=other.example.com&secret=s3cret' })).statusCode, 404)
})

test('host-layer switches are refused until the operator declares the layer exists', async () => {
  const app = await build()
  const post = (payload) => app.inject({ method: 'POST', url: '/api/admin/ops/settings', headers: KEY, payload })
  delete process.env.HOST_LAYER_PORTS; delete process.env.HOST_LAYER_DOMAINS
  assert.equal((await post({ portForwardingEnforced: true })).statusCode, 400)
  assert.equal((await post({ domainRoutingEnabled: true })).statusCode, 400)
  assert.equal(settings.portForwardingEnforced, false)
  assert.equal((await post({ portForwardingEnforced: false })).statusCode, 200) // turning off is always allowed
  process.env.HOST_LAYER_PORTS = '1'
  try { assert.equal((await post({ portForwardingEnforced: true })).statusCode, 200) } finally { delete process.env.HOST_LAYER_PORTS; settings.portForwardingEnforced = false }
})
