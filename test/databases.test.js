'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Fastify = require('fastify')

process.env.GOOGLE_WEB_CLIENT_ID = 'web-client.example'
process.env.ADMIN_KEY = 'test-admin-key'
process.env.MAIL_WEBHOOK_URL = 'https://mail.example.test'
process.env.JWT_SECRET = 'test-secret'

const google = require('../lib/platform/google-identity')
google._setVerifier(async (token) => {
  const [sub, email] = token.split('|')
  return { sub, email, email_verified: true }
})

const { settings } = require('../settings')
const accounts = require('../lib/platform/accounts')
const outbound = require('../lib/platform/outbound')
const panelAuth = require('../lib/panel-auth')
const verifiedEntitlements = require('../lib/verified-entitlement-store')
const store = require('../lib/platform/databases/store')
const { setEngine } = require('../lib/platform/databases/engine')
const { setDumper } = require('../lib/platform/databases/dump')
const { createPgAdmin } = require('../lib/platform/databases/pg-admin')
const sweep = require('../lib/platform/databases/sweep')
const databases = require('../lib/platform/databases/service')
const appRoutes = require('../routes/database-routes')
const panelRoutes = require('../routes/panel-database-routes')
const adminRoutes = require('../routes/admin-database-routes')

const MB = 1024 * 1024
const BASE = 8 * MB
const DAY = 86_400_000

function fakeServer () {
  const dbs = new Map()
  const fake = {
    dbs,
    failCreate: false,
    async create ({ name, connectionLimit }) {
      if (fake.failCreate) throw new Error('disk full')
      dbs.set(name, { bytes: BASE, sessions: 0, open: 0, commits: 0, login: true, readOnly: false, limit: connectionLimit })
      return BASE
    },
    async drop (name) { dbs.delete(name) },
    async setPassword () {},
    async appLogin ({ name, enabled }) { dbs.get(name).appLogin = enabled },
    async setConnectionLimit (name, limit) { dbs.get(name).limit = limit },
    async setReadOnly (name, on) { dbs.get(name).readOnly = on },
    async setLogin (name, on) { dbs.get(name).login = on },
    async stats () { return new Map([...dbs].map(([n, d]) => [n, { ...d }])) },
    async connections () { return [...dbs].filter(([, d]) => d.open).map(([n]) => ({ pid: 7, database: n, state: 'idle', client: '203.0.113.5', application: 'app', since: 1 })) },
    async terminate (name, pid) { return pid === 7 && dbs.has(name) },
    async server () { return { version: '17', maxConnections: 100, openConnections: 0 } }
  }
  return fake
}

let mails = []
function reset () {
  for (const r of store.all()) store.remove(r.id)
  for (const a of accounts.all()) accounts.remove(a.accountId)
  Object.assign(settings, { databasesEnabled: true, databaseHost: 'db.example.test', databaseBans: [], bannedDeviceIds: [], bannedIps: [], maxDatabases: 200, maxDatabasesPerIp: 50, subscriberDeviceIds: [] })
  mails = []
  outbound._setFetch(async (url, init) => { mails.push(JSON.parse(init.body)); return { ok: true } })
  const fake = fakeServer()
  // Like pg_dump, taking a backup opens a session on the database.
  setDumper(async (name) => { fake.dbs.get(name).sessions++; return Buffer.from('dump') })
  setEngine(fake)
  return fake
}

async function build () {
  const app = Fastify()
  await app.register(appRoutes)
  await app.register(panelRoutes)
  await app.register(adminRoutes)
  return app
}

const post = async (url, payload) => {
  const res = await (await build()).inject({ method: 'POST', url, payload })
  return { status: res.statusCode, body: res.json() }
}
const make = (who = 'dev-1', ip = '1.1.1.1') => databases.createFromApp({ deviceId: who, idToken: `sub-${who}|${who}@example.test`, ip, acceptTerms: true })
const owner = (deviceId = 'dev-1') => databases.appOwner(deviceId)
const subscribe = (deviceId) => settings.subscriberDeviceIds.push(deviceId)

test('creating needs a Google account and accepted terms', async () => {
  reset()
  assert.equal((await post('/labs/databases/create', { deviceId: 'dev-1' })).status, 403)
  assert.equal((await post('/labs/databases/create', { deviceId: 'dev-1', idToken: 's|a@example.test', acceptTerms: false })).status, 400)
  const { body } = await post('/labs/databases/create', { deviceId: 'dev-1', idToken: 's|a@example.test', acceptTerms: true })
  assert.match(body.data.database, /^db_[0-9a-f]{12}$/)
  assert.ok(body.data.password.length >= 24)
  assert.ok(!JSON.stringify(store.all()).includes(body.data.password))
  assert.ok(store.all()[0].termsAcceptedAt > 0)
})

test('one database per Google account, also from a second device or a race', async () => {
  reset()
  const results = await Promise.allSettled([make(), make()])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  await assert.rejects(databases.createFromApp({ deviceId: 'dev-2', idToken: 'sub-dev-1|dev-1@example.test', ip: '2.2.2.2', acceptTerms: true }), /already have/)
})

test('merging two accounts keeps their databases on the surviving one', async () => {
  reset()
  await make('dev-1')
  await make('dev-2', '2.2.2.2')
  const keep = accounts.findByDevice('dev-1')
  accounts.merge(keep, accounts.findByDevice('dev-2'))
  assert.deepEqual(store.all().map((r) => r.accountId), [keep.accountId, keep.accountId])
})

test('a web registration and the phone become one account', async () => {
  reset()
  const credentials = require('../lib/platform/credentials')
  accounts.ensureForDevice('dev-1')
  credentials.registerWithGoogle({ sub: 'sub-web', email: 'web@example.test' })
  await databases.createFromApp({ deviceId: 'dev-1', idToken: 'sub-web|web@example.test', ip: '1.1.1.1', acceptTerms: true })
  assert.equal(accounts.all().length, 1)
  assert.equal(accounts.findByDevice('dev-1').googleSub, 'sub-web')
  assert.equal(store.all()[0].accountId, accounts.all()[0].accountId)
})

test('a reinstalled app finds its database after proving the Google account', async () => {
  reset()
  const made = await make()
  const stranger = await post('/labs/databases', { deviceId: 'new-phone' })
  assert.equal(stranger.body.data.items.length, 0)
  const proven = await post('/labs/databases', { deviceId: 'new-phone', idToken: 'sub-dev-1|dev-1@example.test' })
  assert.equal(proven.body.data.items[0].id, made.id)
  assert.equal((await post('/labs/databases', { deviceId: 'new-phone' })).body.data.items.length, 1)
})

test('another device cannot reset, delete or back up the database', async () => {
  const fake = reset()
  const made = await make()
  for (const url of ['/labs/databases/password', '/labs/databases/delete', '/labs/databases/backup']) {
    assert.equal((await post(url, { deviceId: 'dev-2', id: made.id })).status, 404)
  }
  assert.ok(fake.dbs.has(made.id))
})

test('a failed create leaves no record behind', async () => {
  const fake = reset()
  fake.failCreate = true
  await assert.rejects(make(), /could not be created/)
  assert.equal(store.size(), 0)
})

test('free size limits move between the three states', async () => {
  const fake = reset()
  const { id } = await make()
  const db = fake.dbs.get(id)
  const at = async (mb) => { db.bytes = BASE + mb * MB; await sweep.tick(); return [store.get(id).state, db.login, db.readOnly] }
  assert.deepEqual(await at(9), ['read_only', true, true])
  assert.deepEqual(await at(2), ['active', true, false])
  assert.deepEqual(await at(25), ['blocked', false, false])
})

test('Builder raises the limits, and lapsing gives a read-only grace', async () => {
  const fake = reset()
  const { id } = await make()
  const db = fake.dbs.get(id)
  db.bytes = BASE + 500 * MB
  subscribe('dev-1')
  await sweep.tick()
  assert.deepEqual([store.get(id).tier, store.get(id).state, db.limit, db.login], ['builder', 'active', settings.databaseBuilderConnections, true])
  settings.subscriberDeviceIds = []
  const now = Date.now()
  await sweep.tick(now)
  assert.deepEqual([store.get(id).state, store.get(id).reason, db.readOnly], ['read_only', 'lapsed', true])
  db.open = 1
  await sweep.tick(now + (settings.databaseGraceDays + 1) * DAY)
  assert.deepEqual([store.get(id).tier, store.get(id).state, db.login, db.limit], ['free', 'blocked', false, settings.databaseConnections])
})

test('an unused free database is warned, blocked, then removed with a backup', async () => {
  const fake = reset()
  const { id } = await make()
  const start = store.get(id).createdAt
  // Hourly-equivalent daily checks, so no gap looks like downtime.
  const until = async (day) => { for (let d = 1; d <= day; d++) if (store.get(id)) await sweep.tick(start + d * DAY) }
  await until(14)
  assert.ok(store.get(id).warnedAt)
  assert.equal(mails.length, 1)
  assert.equal(mails[0].to, 'dev-1@example.test')
  assert.equal(mails[0].attachments[0].filename, `${id}.sql.gz`)
  await until(21)
  assert.deepEqual([store.get(id).state, store.get(id).reason, fake.dbs.get(id).login], ['blocked', 'idle', false])
  await until(30)
  assert.equal(store.get(id), null)
  assert.equal(fake.dbs.size, 0)
  assert.equal(mails.length, 2)
})

test('any connection keeps it, and downtime of the checker never counts', async () => {
  const fake = reset()
  const { id } = await make()
  const start = store.get(id).createdAt
  await sweep.tick(start + 90 * DAY)
  assert.ok(store.get(id))
  assert.equal(store.get(id).state, 'active')
  for (let d = 91; d < 140; d++) { fake.dbs.get(id).sessions++; await sweep.tick(start + d * DAY) }
  assert.equal(store.get(id).state, 'active')
})

test('Builder databases are never removed for being unused', async () => {
  reset()
  subscribe('dev-1')
  const { id } = await make()
  const start = store.get(id).createdAt
  for (let d = 1; d <= 60; d++) await sweep.tick(start + d * DAY)
  assert.equal(store.get(id).state, 'active')
})

test('restore brings back a database blocked for being unused', async () => {
  const fake = reset()
  const { id } = await make()
  const start = store.get(id).createdAt
  for (let d = 1; d <= 22; d++) await sweep.tick(start + d * DAY)
  const out = await databases.restore(await owner(), id)
  assert.equal(out.state, 'active')
  assert.equal(fake.dbs.get(id).login, true)
})

test('a mail failure does not stop removal', async () => {
  reset()
  outbound._setFetch(async () => ({ ok: false, status: 500 }))
  const { id } = await make()
  const start = store.get(id).createdAt
  for (let d = 1; d <= 30; d++) if (store.get(id)) await sweep.tick(start + d * DAY)
  assert.equal(store.get(id), null)
})

test('a removal that fails mails the goodbye only once', async () => {
  const fake = reset()
  const { id } = await make()
  const start = store.get(id).createdAt
  fake.drop = async () => { throw new Error('busy') }
  for (let d = 1; d <= 33; d++) await sweep.tick(start + d * DAY)
  assert.equal(mails.length, 2)
  assert.ok(store.get(id))
})

test('a restore made while the sweep runs is not overwritten', async () => {
  const fake = reset()
  const { id } = await make()
  fake.dbs.get(id).bytes = BASE + 9 * MB
  fake.setReadOnly = async () => { store.set(id, { ...store.get(id), lastActiveAt: 123 }) }
  await sweep.tick()
  assert.equal(store.get(id).lastActiveAt, 123)
})

test('a bad Google token is refused without asking the app to sign again', async () => {
  reset()
  google._setVerifier(async () => { throw new Error('nope') })
  const res = await post('/labs/databases/create', { deviceId: 'dev-1', idToken: 'x', acceptTerms: true })
  google._setVerifier(async (token) => { const [sub, email] = token.split('|'); return { sub, email, email_verified: true } })
  assert.equal(res.status, 403)
  assert.match(res.body.error, /Google sign-in/)
})

test('a backup can be asked for once a day', async () => {
  reset()
  const { id } = await make()
  assert.equal((await post('/labs/databases/backup', { deviceId: 'dev-1', id })).status, 200)
  assert.equal((await post('/labs/databases/backup', { deviceId: 'dev-1', id })).status, 429)
})

test('the web page is for Builder only', async () => {
  reset()
  await make()
  const account = accounts.findByDevice('dev-1')
  const session = accounts.createSession(account.accountId, 'dev-1', {})
  const headers = { authorization: `Bearer ${panelAuth.signPanelToken({ deviceId: 'dev-1', accountId: account.accountId, sid: session.sessionId })}` }
  const app = await build()
  const get = async (url) => (await app.inject({ method: 'GET', url, headers }))
  const free = (await get('/api/panel/databases')).json().data
  assert.deepEqual([free.eligible, free.items], [false, []])
  assert.equal((await get(`/api/panel/databases/${store.all()[0].id}/connections`)).statusCode, 403)
  subscribe('dev-1')
  assert.equal((await get('/api/panel/databases')).json().data.items.length, 1)
  assert.equal((await app.inject({ method: 'GET', url: '/api/panel/databases' })).statusCode, 401)
})

test('admin sees connections, closes one, bans and unbans', async () => {
  const fake = reset()
  const { id } = await make()
  fake.dbs.get(id).open = 1
  const app = await build()
  const headers = { 'x-admin-key': 'test-admin-key' }
  const call = (method, url, payload) => app.inject({ method, url, payload, headers })
  const data = (await call('GET', '/api/admin/databases')).json().data
  assert.equal(data.items[0].email, 'dev-1@example.test')
  assert.equal(data.items[0].connections.length, 1)
  assert.equal((await call('DELETE', `/api/admin/databases/${id}/connections/7`)).statusCode, 200)
  assert.equal((await call('POST', `/api/admin/databases/${id}/ban`, { reason: 'spam', everywhere: true })).statusCode, 200)
  assert.deepEqual([fake.dbs.get(id).login, settings.bannedDeviceIds, settings.bannedIps], [false, ['dev-1'], ['1.1.1.1']])
  await assert.rejects(make(), /cannot create/)
  await call('DELETE', `/api/admin/databases/bans/${data.items[0].accountId}`)
  assert.equal(fake.dbs.get(id).login, true)
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/databases' })).statusCode, 401)
})

test('admin configuration rejects limits out of order', async () => {
  reset()
  const app = await build()
  const save = (payload) => app.inject({ method: 'POST', url: '/api/admin/databases/config', payload, headers: { 'x-admin-key': 'test-admin-key' } })
  assert.equal((await save({ databaseWarnMb: 9 })).statusCode, 400)
  assert.equal((await save({ databaseIdleDeleteDays: 10 })).statusCode, 400)
  assert.equal((await save({ databaseBuilderMb: 2048 })).statusCode, 200)
  assert.equal(settings.databaseBuilderMb, 2048)
  settings.databaseBuilderMb = 1024
})

function fakeStorage () {
  const objects = new Map()
  const snapshots = require('../lib/snapshot-store')
  Object.assign(process.env, { R2_ACCOUNT_ID: 'a', R2_ACCESS_KEY: 'b', R2_SECRET_KEY: 'c', R2_BUCKET: 'd', LABS_DATA_KEY: 'test-data-key' })
  snapshots._setClientFactory(() => ({
    async send (command) {
      const { Key } = command.input
      if (command.constructor.name === 'DeleteObjectCommand') objects.delete(Key)
      return { ContentLength: objects.get(Key)?.length }
    }
  }), async (_client, { Key, Body }) => {
    const chunks = []
    for await (const chunk of Body) chunks.push(chunk)
    objects.set(Key, Buffer.concat(chunks))
  })
  return objects
}

test('one encrypted copy per database, replaced daily and removed with it', async () => {
  reset()
  const backup = require('../lib/platform/databases/backup')
  const { readArchive } = require('../lib/dr/archive')
  const { Readable } = require('stream')
  const objects = fakeStorage()
  const { database } = await make()
  const now = Date.now()
  assert.deepEqual(await backup.tick(now), { saved: 1, failed: 0 })
  assert.deepEqual(await backup.tick(now + 3600_000), { saved: 0, failed: 0 })
  assert.deepEqual(await backup.tick(now + DAY), { saved: 1, failed: 0 })
  assert.deepEqual([...objects.keys()], [backup.keyOf(database)])
  const { meta, payload } = await readArchive(backup.passphrase(), Readable.from([objects.get(backup.keyOf(database))]))
  const chunks = []
  for await (const chunk of payload) chunks.push(chunk)
  assert.equal(meta.name, database)
  assert.equal(Buffer.concat(chunks).toString(), 'dump')
  await databases.remove(await owner(), database)
  assert.equal(objects.size, 0)
})

test('a failed dump keeps the previous copy', async () => {
  reset()
  const backup = require('../lib/platform/databases/backup')
  const objects = fakeStorage()
  const { database } = await make()
  const now = Date.now()
  await backup.tick(now)
  const before = objects.get(backup.keyOf(database))
  setDumper(async () => { throw new Error('pg_dump failed') })
  assert.deepEqual(await backup.tick(now + DAY), { saved: 0, failed: 1 })
  assert.equal(objects.get(backup.keyOf(database)), before)
})

test('the adapter refuses names and passwords it did not generate', async () => {
  const sent = []
  class Client {
    async connect () {}
    async end () {}
    async query (sql) { sent.push(sql); return { rows: [{ bytes: '10' }] } }
  }
  const admin = createPgAdmin({ url: 'postgres://example', Client })
  await assert.rejects(admin.drop('postgres'), /Invalid database name/)
  await assert.rejects(admin.create({ name: 'db_0123456789ab', password: "x'; DROP ROLE postgres; --", connectionLimit: 5 }), /Invalid password/)
  assert.equal(sent.length, 0)
  await admin.create({ name: 'db_0123456789ab', password: 'a'.repeat(32), connectionLimit: 5 })
  assert.match(sent.join('\n'), /REVOKE CONNECT, TEMPORARY ON DATABASE "db_0123456789ab" FROM PUBLIC/)
})

test('a linked phone gets its own login without changing the owner password', async () => {
  const fake = reset()
  const { database, password } = await make()
  const { body } = await post('/labs/databases/app-login', { deviceId: 'dev-1', id: database })
  assert.equal(body.data.username, `${database}_app`)
  assert.notEqual(body.data.password, password)
  assert.equal(fake.dbs.get(database).appLogin, true)
  assert.equal((await post('/labs/databases/app-login', { deviceId: 'stranger', id: database })).status, 404)
})

test('the connected Google account is offered again without a new sign-in', async () => {
  reset()
  const { database } = await make()
  await databases.remove(await owner(), database)
  const listed = await post('/labs/databases', { deviceId: 'dev-1' })
  assert.equal(listed.body.data.connectedEmail, 'd•••@example.test')
  const made = await post('/labs/databases/create', { deviceId: 'dev-1', acceptTerms: true })
  assert.match(made.body.data.database, /^db_/)
  assert.equal((await post('/labs/databases/create', { deviceId: 'nobody', acceptTerms: true })).status, 403)
})

test('disconnecting lets the phone use another Google account, even with the same purchase', async () => {
  reset()
  verifiedEntitlements.set('dev-1', { purchaseToken: 'token-1' })
  const first = accounts.ensureForDevice('dev-1', 'token-1')
  require('../lib/platform/credentials').linkGoogle(first.accountId, { sub: 'old', email: 'old@example.test' })
  const other = { deviceId: 'dev-1', idToken: 'new|new@example.test', acceptTerms: true }
  assert.equal((await post('/labs/databases/create', other)).status, 400)
  const cleared = await post('/labs/databases/disconnect', { deviceId: 'dev-1' })
  assert.equal(cleared.body.data.connectedEmail, null)
  assert.equal((await post('/labs/databases/create', other)).status, 200)
  const now = accounts.ensureForDevice('dev-1', 'token-1')
  assert.notEqual(now.accountId, first.accountId)
  assert.equal(accounts.getById(first.accountId).googleSub, 'old')
})

test('a phone with a database cannot disconnect its account', async () => {
  reset()
  await make()
  assert.equal((await post('/labs/databases/disconnect', { deviceId: 'dev-1' })).status, 409)
})
