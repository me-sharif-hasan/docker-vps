'use strict'

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret'
process.env.ADMIN_KEY = 'legacy-admin-key'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const Fastify = require('fastify')
const { Server } = require('ssh2')

const { sessions } = require('../lib/session-store')
const panelAuth = require('../lib/panel-auth')
const accounts = require('../lib/platform/accounts')
const tickets = require('../lib/platform/tickets')
const audit = require('../lib/platform/audit')
const notifications = require('../lib/platform/notifications')
const support = require('../lib/platform/support')
const webConsole = require('../lib/platform/web-console')
const panelRoutes = require('../routes/panel-routes')
const adminRoutes = require('../routes/admin-platform-routes')

const LAB_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const LAB_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ADMIN = { 'x-admin-key': 'legacy-admin-key' }

const KEY = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' }
}).privateKey

function fakeSshd () {
  const server = new Server({ hostKeys: [KEY] }, (client) => {
    client.on('authentication', (ctx) => ctx.accept())
    client.on('ready', () => client.on('session', (accept) => {
      const session = accept()
      session.on('pty', (ok) => ok && ok())
      session.on('shell', (ok) => ok().write('welcome$ '))
    }))
    client.on('error', () => {})
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

async function start (t) {
  const sshd = await fakeSshd()
  sessions.clear(); accounts._reset(); tickets._reset(); notifications._reset()
  for (const old of tickets.all()) tickets.removeAllFor(old.accountId)
  for (const [uuid, deviceId] of [[LAB_A, 'sup-A'], [LAB_B, 'sup-B']]) {
    sessions.set(uuid, { uuid, deviceId, sshPort: sshd.address().port, createdAt: Date.now(), expiresAt: Date.now() + 600000, privateKey: KEY })
  }
  const app = Fastify({ forceCloseConnections: true })
  await app.register(panelRoutes)
  await app.register(adminRoutes)
  await app.ready()
  t.after(async () => { webConsole._reset(); sessions.clear(); await app.close(); sshd.close() })

  const signIn = async (deviceId) => {
    const { code } = panelAuth.createPairingCode(deviceId)
    const res = await app.inject({ method: 'POST', url: '/api/panel/signin', payload: { code } })
    assert.equal(res.statusCode, 200, res.body)
    return { authorization: `Bearer ${res.json().data.token}` }
  }
  const call = (headers, method, url, payload) => app.inject({ method, url, headers, payload })
  const user = await signIn('sup-A')
  await signIn('sup-B')
  const opened = await call(user, 'POST', '/api/panel/tickets', { subject: 'Broken', body: 'help', uuid: LAB_A })
  assert.equal(opened.statusCode, 200, opened.body)
  const id = opened.json().data.ticketId
  const admin = (method, path, payload) => call(ADMIN, method, `/api/admin/tickets/${id}${path}`, payload)
  const account = accounts.findByDevice('sup-A')
  return { app, call, user, admin, id, account }
}

test('the queue shows who is waiting, with the customer and server beside the ticket', async (t) => {
  const { call, admin, account } = await start(t)
  const list = () => call(ADMIN, 'GET', '/api/admin/tickets').then(r => r.json().data)
  assert.equal((await list())[0].needsReply, true)

  const d = (await admin('GET', '')).json().data
  assert.equal(d.customer.accountId, account.accountId)
  assert.deepEqual(d.servers.map(s => s.uuid), [LAB_A])
  assert.ok(!JSON.stringify(d).includes('PRIVATE KEY'))
  assert.ok(!JSON.stringify(d).includes('sup-A'), 'device ids are not part of the ticket view')

  await admin('POST', '/reply', { body: 'looking' })
  const row = (await list())[0]
  assert.equal(row.needsReply, false)
  assert.ok(row.assignee, 'whoever replies first takes the ticket')
})

test('private notes and triage never reach the owner', async (t) => {
  const { call, user, admin, id } = await start(t)
  assert.equal((await admin('POST', '/notes', { body: 'suspect disk SECRETNOTE' })).statusCode, 200)
  assert.equal((await admin('POST', '/triage', { priority: 'urgent', assignee: 'sam' })).statusCode, 200)
  assert.equal((await admin('POST', '/triage', { priority: 'whenever' })).statusCode, 400)
  const seen = await call(user, 'GET', `/api/panel/tickets/${id}`)
  assert.ok(!/SECRETNOTE|urgent|"sam"/.test(seen.body), seen.body)
  const exported = await call(user, 'GET', '/api/panel/account/export')
  assert.ok(!exported.body.includes('SECRETNOTE'))
})

test('support only touches servers of the ticket owner', async (t) => {
  const { admin } = await start(t)
  assert.equal((await admin('POST', '/diagnose', { uuid: LAB_B })).statusCode, 404)
  assert.equal((await admin('POST', '/fix', { uuid: LAB_B, action: 'restart' })).statusCode, 404)
  assert.equal((await admin('POST', '/fix', { uuid: LAB_A, action: 'restart' })).statusCode, 400, 'a free lab has no repairs')
})

test('a terminal needs the owner\'s permission, and ends when it is withdrawn', async (t) => {
  const { call, user, admin, id, account } = await start(t)
  assert.equal((await admin('POST', '/console', {})).statusCode, 403)

  const other = await call(ADMIN, 'POST', `/api/admin/users/${accounts.findByDevice('sup-B').accountId}/tickets`, { subject: 's', body: 'b', uuid: LAB_A })
  assert.equal(other.statusCode, 404, 'a ticket cannot point at someone else\'s server')

  const allow = (v) => call(user, 'POST', `/api/panel/tickets/${id}/access`, { allow: v })
  const allowed = (await allow(true)).json().data
  assert.ok(allowed.supportAccessUntil > Date.now() + 23 * 3600000)

  const opened = await admin('POST', '/console', { cols: 80, rows: 24 })
  assert.equal(opened.statusCode, 200, opened.body)
  const input = () => call(ADMIN, 'POST', `/api/admin/console/${opened.json().data.consoleId}/input`, { data: 'ls\r' })
  assert.equal((await input()).statusCode, 200)
  // The owner's panel cannot drive support's terminal.
  assert.equal((await call(user, 'POST', `/api/panel/console/${opened.json().data.consoleId}/input`, { data: 'x' })).statusCode, 404)

  await allow(false)
  assert.equal((await input()).statusCode, 404)
  assert.equal((await admin('POST', '/console', {})).statusCode, 403)

  const actions = audit.forAccount(account.accountId).map(e => e.action)
  for (const a of ['support.access_allowed', 'support.console_opened', 'support.console_closed', 'support.access_removed']) assert.ok(actions.includes(a), `${a} in ${actions}`)
  assert.ok(notifications.list(account.accountId).some(n => /opened a terminal/.test(n.title)))
})

test('closing the ticket withdraws permission; expired permission does not count', async (t) => {
  const { call, user, admin, id } = await start(t)
  await call(user, 'POST', `/api/panel/tickets/${id}/access`, { allow: true })
  assert.equal(tickets.accessUntil(tickets.get(id), Date.now() + 25 * 3600000), null)
  await admin('POST', '/status', { status: 'closed' })
  await admin('POST', '/status', { status: 'open' })
  assert.equal((await admin('POST', '/console', {})).statusCode, 403)
})

test('support can start a conversation', async (t) => {
  const { call, user, account } = await start(t)
  const r = await call(ADMIN, 'POST', `/api/admin/users/${account.accountId}/tickets`, { subject: 'Your disk', body: 'It is filling up', uuid: LAB_A })
  assert.equal(r.statusCode, 200, r.body)
  const mine = (await call(user, 'GET', '/api/panel/tickets')).json().data
  assert.ok(mine.some(x => x.subject === 'Your disk'))
})

test('repairs are a fixed list and the probe is read back correctly', async () => {
  await assert.rejects(() => support.fix(LAB_A, 'constructor'), /Unknown repair/)
  await assert.rejects(() => support.fix(LAB_A, 'delete'), /Unknown repair/)
  assert.deepEqual(support.parseProbe('disk=91%\nsshd=2\nproc=20480 node\nproc=1024 s shd\n'), {
    disk: '91%', sshd: '2', processes: [{ name: 'node', memMb: 20 }, { name: 's shd', memMb: 1 }]
  })
})
