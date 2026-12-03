'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Fastify = require('fastify')
const crypto = require('node:crypto')

process.env.JWT_SECRET = 'test-secret'

// auth.js needs a real Google service account file at load time. The panel
// routes never call it, so stub the module instead of requiring a secret.
const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {} }

const containerManager = require('../container-manager')
const destroyed = []
containerManager.destroyContainer = async (uuid) => { destroyed.push(uuid); return {} }

const lifecycle = require('../lib/persisted-lab-lifecycle')
const calls = []
lifecycle.startServer = async (u) => { calls.push(['start', u]) }
lifecycle.stopPersistedLab = async (u) => { calls.push(['stop', u]) }
lifecycle.restartServer = async (u) => { calls.push(['restart', u]) }
lifecycle.reinstallServer = async (u) => { calls.push(['reinstall', u]); return { safetyBackupKey: 'k' } }
lifecycle.backupNow = async (u) => { calls.push(['backup', u]); return { createdAt: 123, sizeBytes: 9 } }
lifecycle.restoreBackup = async (u, key) => { calls.push(['restore', u, key]) }

const snapshotStore = require('../lib/snapshot-store')
let backupList = []
snapshotStore.listBackups = async () => backupList
snapshotStore.presignedDownloadUrl = async (u, key) => `https://r2.example/${key}?sig=1`

const keySync = require('../lib/platform/key-sync')
const synced = []
keySync.applyAuthorizedKeys = async (rec) => { synced.push(rec.uuid) }

const { sessions } = require('../lib/session-store')
const persistedStore = require('../lib/persisted-lab-store')
const verifiedEntitlements = require('../lib/verified-entitlement-store')
const { settings } = require('../settings')
const panelAuth = require('../lib/panel-auth')
const accounts = require('../lib/platform/accounts')
const forwards = require('../lib/platform/forwards')
const domains = require('../lib/platform/domains')
const outbound = require('../lib/platform/outbound')
const totp = require('../lib/totp')
const panelRoutes = require('../routes/panel-routes')

const LAB_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const LAB_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SRV_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

async function build () {
  const app = Fastify()
  await app.register(panelRoutes)
  return app
}

function resetPlatform () {
  const fs = require('node:fs'); const path = require('node:path')
  for (const f of fs.readdirSync(process.env.LABS_DATA_DIR)) fs.rmSync(path.join(process.env.LABS_DATA_DIR, f), { force: true })
  accounts._reset(); forwards._reset(); domains._reset()
  require('../lib/platform/tickets')._reset(); require('../lib/platform/ssh-keys')._reset()
  require('../lib/platform/access-rules')._reset(); require('../lib/platform/notifications')._reset()
}

function seed () {
  resetPlatform()
  sessions.clear()
  sessions.set(LAB_A, { uuid: LAB_A, deviceId: 'dev-A', sshPort: 32001, createdAt: Date.now(), expiresAt: Date.now() + 600000, privateKey: 'TOPSECRET', containerId: 'abc' })
  sessions.set(LAB_B, { uuid: LAB_B, deviceId: 'dev-B', sshPort: 32002, expiresAt: Date.now() + 600000, privateKey: 'OTHERSECRET' })
  calls.length = 0; destroyed.length = 0; synced.length = 0
}

function seedSaved (deviceId = 'dev-A') {
  persistedStore.set(deviceId, { deviceId, uuid: SRV_A, containerId: 'c-secret-id', sshPort: 32500, projectId: 61000, publicKey: 'ssh-rsa PUB', privateKey: 'SAVEDSECRET', state: 'running', createdAt: Date.now(), lastSeenAt: Date.now(), snapshotKey: null })
}

test.afterEach(() => {
  persistedStore.remove('dev-A'); persistedStore.remove('dev-B')
  verifiedEntitlements.remove('dev-A')
  settings.subscriberDeviceIds = settings.subscriberDeviceIds.filter(d => d !== 'dev-A')
  settings.udpRequestsOpen = false; settings.portForwardingEnforced = false
  settings.persistedLabsEnabled = false
  outbound._setFetch(null); delete process.env.MAIL_WEBHOOK_URL
  backupList = []
})

async function signIn (app, deviceId) {
  const { code } = panelAuth.createPairingCode(deviceId)
  const res = await app.inject({ method: 'POST', url: '/api/panel/signin', payload: { code } })
  assert.equal(res.statusCode, 200, res.body)
  return { authorization: `Bearer ${res.json().data.token}` }
}
const j = (res) => res.json().data

// ── pairing + sign-in ────────────────────────────────────────────────
test('pairing code is only issued to the device that owns the uuid', async () => {
  seed(); const app = await build()
  const ok = await app.inject({ method: 'POST', url: '/labs/panel/pairing-code', payload: { uuid: LAB_A, deviceId: 'dev-A' } })
  assert.equal(ok.statusCode, 200)
  assert.match(j(ok).code, /^[A-Z0-9]{8}$/)
  assert.equal((await app.inject({ method: 'POST', url: '/labs/panel/pairing-code', payload: { uuid: LAB_A, deviceId: 'dev-B' } })).statusCode, 404)
  assert.equal((await app.inject({ method: 'POST', url: '/labs/panel/pairing-code', payload: { uuid: 'nope', deviceId: 'dev-A' } })).statusCode, 404)
})

test('signin rejects a wrong code and a reused code', async () => {
  seed(); const app = await build()
  assert.equal((await app.inject({ method: 'POST', url: '/api/panel/signin', payload: { code: 'ZZZZZZZZ' } })).statusCode, 401)
  const { code } = panelAuth.createPairingCode('dev-A')
  assert.equal((await app.inject({ method: 'POST', url: '/api/panel/signin', payload: { code } })).statusCode, 200)
  assert.equal((await app.inject({ method: 'POST', url: '/api/panel/signin', payload: { code } })).statusCode, 401)
})

test('2FA account: signin returns a challenge, wrong and replayed codes fail, the right code gives a session', async () => {
  seed(); const app = await build()
  const acc = accounts.ensureForDevice('dev-A')
  const { secret } = accounts.beginTotp(acc.accountId)
  const enrolAt = Date.now() - 120_000 // enrolled two minutes ago, so a code for "now" is a newer step
  accounts.confirmTotp(acc.accountId, totp.code(secret, enrolAt), enrolAt)

  const { code } = panelAuth.createPairingCode('dev-A')
  const first = await app.inject({ method: 'POST', url: '/api/panel/signin', payload: { code } })
  assert.equal(j(first).needsTotp, true)
  assert.equal(j(first).token, undefined)

  const post = (c) => app.inject({ method: 'POST', url: '/api/panel/signin/totp', payload: { challenge: j(first).challenge, code: c } })
  assert.equal((await post('000000')).statusCode, 401)
  assert.equal((await app.inject({ method: 'POST', url: '/api/panel/signin/totp', payload: { challenge: 'not.a.token', code: '123456' } })).statusCode, 401)

  const good = totp.code(secret)
  const ok = await post(good)
  assert.equal(ok.statusCode, 200, ok.body)
  assert.ok(j(ok).token)
  assert.equal((await post(good)).statusCode, 401) // same code cannot be replayed
  const me = await app.inject({ method: 'GET', url: '/api/panel/me', headers: { authorization: `Bearer ${j(ok).token}` } })
  assert.equal(me.statusCode, 200)
})

test('panel endpoints need a live session; a signed-out or forged token fails', async () => {
  seed(); const app = await build()
  for (const url of ['/api/panel/me', `/api/panel/servers/${LAB_A}`, '/api/panel/activity', '/api/panel/keys', '/api/panel/tickets']) {
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401, url)
  }
  assert.equal((await app.inject({ method: 'GET', url: '/api/panel/me', headers: { authorization: 'Bearer abc.def.ghi' } })).statusCode, 401)
  const headers = await signIn(app, 'dev-A')
  assert.equal((await app.inject({ method: 'GET', url: '/api/panel/me', headers })).statusCode, 200)
  await app.inject({ method: 'POST', url: '/api/panel/signout', headers })
  assert.equal((await app.inject({ method: 'GET', url: '/api/panel/me', headers })).statusCode, 401)
})

test('a revoked session stops working immediately', async () => {
  seed(); const app = await build()
  const h1 = await signIn(app, 'dev-A'); const h2 = await signIn(app, 'dev-A')
  const list = j(await app.inject({ method: 'GET', url: '/api/panel/sessions', headers: h1 }))
  assert.equal(list.length, 2)
  const other = list.find(s => !s.current)
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/panel/sessions/${other.sessionId}`, headers: h1 })).statusCode, 200)
  assert.equal((await app.inject({ method: 'GET', url: '/api/panel/me', headers: h2 })).statusCode, 401)
})

// ── overview + ownership ─────────────────────────────────────────────
test('me lists own servers only, leaks no key or internal id, and states capabilities honestly', async () => {
  seed(); seedSaved(); const app = await build()
  const headers = await signIn(app, 'dev-A')
  const res = await app.inject({ method: 'GET', url: '/api/panel/me', headers })
  const body = res.body
  assert.ok(body.includes(LAB_A) && body.includes(SRV_A))
  assert.ok(!body.includes(LAB_B))
  for (const leak of ['TOPSECRET', 'OTHERSECRET', 'SAVEDSECRET', 'privateKey', 'containerId', 'c-secret-id', 'projectId', 'deviceId', 'dev-A']) assert.ok(!body.includes(leak), `leaked ${leak}`)
  assert.ok(!/docker|podman/i.test(body))
  const caps = j(res).capabilities
  assert.equal(caps.portForwarding, false); assert.equal(caps.domainRouting, false); assert.equal(caps.udp, false)
})

test('every server-scoped route answers 404 for someone else\'s server', async () => {
  seed(); const app = await build()
  const headers = await signIn(app, 'dev-A')
  const table = [
    ['GET', `/api/panel/servers/${LAB_B}`], ['POST', `/api/panel/servers/${LAB_B}/power`, { action: 'stop', confirm: 'END' }],
    ['GET', `/api/panel/servers/${LAB_B}/backups`], ['POST', `/api/panel/servers/${LAB_B}/backups`],
    ['POST', `/api/panel/servers/${LAB_B}/backups/restore`, { id: '1', confirm: 'RESTORE' }],
    ['GET', `/api/panel/servers/${LAB_B}/backups/1/download`],
    ['POST', `/api/panel/servers/${LAB_B}/forwards`, { internalPort: 3000 }],
    ['PATCH', `/api/panel/servers/${LAB_B}/forwards/x`, { enabled: true }], ['DELETE', `/api/panel/servers/${LAB_B}/forwards/x`],
    ['POST', `/api/panel/servers/${LAB_B}/udp-request`, { useCase: 'a game server for friends' }],
    ['POST', `/api/panel/servers/${LAB_B}/access-rules`, { cidr: '1.2.3.4' }], ['DELETE', `/api/panel/servers/${LAB_B}/access-rules/x`],
    ['POST', `/api/panel/servers/${LAB_B}/domains`, { hostname: 'a.example.com' }],
    ['POST', `/api/panel/servers/${LAB_B}/domains/x/check`], ['DELETE', `/api/panel/servers/${LAB_B}/domains/x`],
    ['POST', '/api/panel/keys', { publicKey: 'ssh-ed25519 AAAA', uuid: LAB_B }],
    ['POST', '/api/panel/tickets', { subject: 's', body: 'b', uuid: LAB_B }]
  ]
  for (const [method, url, payload] of table) {
    const res = await app.inject({ method, url, headers, payload })
    assert.equal(res.statusCode, 404, `${method} ${url} -> ${res.statusCode} ${res.body}`)
  }
  assert.ok(sessions.has(LAB_B)); assert.deepEqual(destroyed, [])
})

// ── power ────────────────────────────────────────────────────────────
test('free lab: only END with typed confirmation, and it is really ended', async () => {
  seed(); const app = await build()
  const headers = await signIn(app, 'dev-A')
  const url = `/api/panel/servers/${LAB_A}/power`
  assert.equal((await app.inject({ method: 'POST', url, headers, payload: { action: 'restart' } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url, headers, payload: { action: 'stop', confirm: 'yes' } })).statusCode, 400)
  assert.deepEqual(destroyed, [])
  assert.equal((await app.inject({ method: 'POST', url, headers, payload: { action: 'stop', confirm: 'END' } })).statusCode, 200)
  assert.deepEqual(destroyed, [LAB_A])
})

test('saved server: start / stop / restart call the right operation; reinstall needs REINSTALL', async () => {
  seed(); seedSaved(); const app = await build()
  const headers = await signIn(app, 'dev-A')
  const url = `/api/panel/servers/${SRV_A}/power`
  for (const action of ['start', 'stop', 'restart']) assert.equal((await app.inject({ method: 'POST', url, headers, payload: { action } })).statusCode, 200)
  assert.deepEqual(calls.map(c => c[0]), ['start', 'stop', 'restart'])
  assert.equal((await app.inject({ method: 'POST', url, headers, payload: { action: 'reinstall' } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url, headers, payload: { action: 'reinstall', confirm: 'REINSTALL' } })).statusCode, 200)
  assert.equal(calls.at(-1)[0], 'reinstall')
  assert.equal((await app.inject({ method: 'POST', url, headers, payload: { action: 'explode' } })).statusCode, 400)
})

test('runtime error text never reaches the user', async () => {
  seed(); seedSaved(); const app = await build()
  const headers = await signIn(app, 'dev-A')
  lifecycle.restartServer = async () => { throw new Error('podman restart abc: Error: container state improper') }
  const res = await app.inject({ method: 'POST', url: `/api/panel/servers/${SRV_A}/power`, headers, payload: { action: 'restart' } })
  assert.equal(res.statusCode, 500)
  assert.ok(!/podman|container/i.test(res.body))
  lifecycle.restartServer = async (u) => { calls.push(['restart', u]) }
})

test('a curated message from our own code is passed through', async () => {
  seed(); seedSaved(); const app = await build()
  const headers = await signIn(app, 'dev-A')
  lifecycle.startServer = async () => { throw new Error('This server is suspended. Contact support.') }
  const res = await app.inject({ method: 'POST', url: `/api/panel/servers/${SRV_A}/power`, headers, payload: { action: 'start' } })
  assert.match(res.json().error, /suspended/)
  lifecycle.startServer = async (u) => { calls.push(['start', u]) }
})

// ── backups ──────────────────────────────────────────────────────────
test('backups: list hides storage keys, free lab has none, create/restore/download work and are guarded', async () => {
  seed(); seedSaved(); const app = await build()
  const headers = await signIn(app, 'dev-A')
  backupList = [{ key: `lab-backups/${SRV_A}/3000.tar`, sizeBytes: 5, createdAt: 3000, legacy: false }, { key: `lab-snapshots/${SRV_A}.tar`, sizeBytes: 4, createdAt: 10, legacy: true }]
  const list = await app.inject({ method: 'GET', url: `/api/panel/servers/${SRV_A}/backups`, headers })
  assert.deepEqual(j(list).backups.map(b => b.id), ['3000', 'legacy'])
  assert.ok(!list.body.includes('lab-backups') && !list.body.includes('lab-snapshots'))
  assert.deepEqual(j(await app.inject({ method: 'GET', url: `/api/panel/servers/${LAB_A}/backups`, headers })).backups, [])
  assert.equal((await app.inject({ method: 'POST', url: `/api/panel/servers/${SRV_A}/backups`, headers })).statusCode, 200)
  assert.equal((await app.inject({ method: 'POST', url: `/api/panel/servers/${LAB_A}/backups`, headers })).statusCode, 400) // free lab

  const url = `/api/panel/servers/${SRV_A}/backups/restore`
  assert.equal((await app.inject({ method: 'POST', url, headers, payload: { id: '3000', confirm: 'nope' } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url, headers, payload: { id: '9999', confirm: 'RESTORE' } })).statusCode, 404)
  assert.equal((await app.inject({ method: 'POST', url, headers, payload: { id: '3000', confirm: 'RESTORE' } })).statusCode, 200)
  assert.deepEqual(calls.filter(c => c[0] === 'restore'), [['restore', SRV_A, `lab-backups/${SRV_A}/3000.tar`]])

  const dl = await app.inject({ method: 'GET', url: `/api/panel/servers/${SRV_A}/backups/3000/download`, headers })
  assert.match(j(dl).url, /^https:\/\/r2\.example\//)
  assert.equal((await app.inject({ method: 'GET', url: `/api/panel/servers/${SRV_A}/backups/12345/download`, headers })).statusCode, 404)
})

// ── forwards ─────────────────────────────────────────────────────────
test('port forwards: saved servers only, plan limit, drafts until enforced, UDP gated twice', async () => {
  seed(); seedSaved(); settings.subscriberDeviceIds.push('dev-A')
  settings.persistedLabsEnabled = true // without the kill switch nobody is on a server plan
  const app = await build()
  const headers = await signIn(app, 'dev-A')
  const base = `/api/panel/servers/${SRV_A}/forwards`
  assert.equal((await app.inject({ method: 'POST', url: `/api/panel/servers/${LAB_A}/forwards`, headers, payload: { internalPort: 3000 } })).statusCode, 400)

  const created = await app.inject({ method: 'POST', url: base, headers, payload: { internalPort: 3000 } })
  assert.equal(created.statusCode, 200, created.body)
  assert.equal(j(created).status, 'draft'); assert.equal(j(created).enabled, false)
  assert.ok(j(created).externalPort >= settings.forwardPortStart)

  const on = await app.inject({ method: 'PATCH', url: `${base}/${j(created).forwardId}`, headers, payload: { enabled: true } })
  assert.equal(j(on).enabled, true); assert.equal(j(on).status, 'draft') // still draft: nothing enforces it
  settings.portForwardingEnforced = true
  assert.equal(j(await app.inject({ method: 'GET', url: `/api/panel/servers/${SRV_A}`, headers })).forwards[0].status, 'active')

  assert.equal((await app.inject({ method: 'POST', url: base, headers, payload: { internalPort: 22 } })).statusCode, 400)
  assert.match((await app.inject({ method: 'POST', url: base, headers, payload: { internalPort: 53, protocol: 'udp' } })).json().error, /not available yet/)
  assert.match((await app.inject({ method: 'POST', url: `/api/panel/servers/${SRV_A}/udp-request`, headers, payload: { useCase: 'a game server for friends' } })).json().error, /not available yet/)
  settings.udpRequestsOpen = true
  assert.equal((await app.inject({ method: 'POST', url: `/api/panel/servers/${SRV_A}/udp-request`, headers, payload: { useCase: 'a game server for friends' } })).statusCode, 200)
  assert.match((await app.inject({ method: 'POST', url: base, headers, payload: { internalPort: 53, protocol: 'udp' } })).json().error, /needs approval/)
  assert.equal((await app.inject({ method: 'DELETE', url: `${base}/${j(created).forwardId}`, headers })).statusCode, 200)
})

// ── domains ──────────────────────────────────────────────────────────
test('port forwards: with the persisted-labs switch off the account is on the free plan and gets none', async () => {
  seed(); seedSaved(); settings.subscriberDeviceIds.push('dev-A'); settings.persistedLabsEnabled = false
  const app = await build()
  const headers = await signIn(app, 'dev-A')
  const res = await app.inject({ method: 'POST', url: `/api/panel/servers/${SRV_A}/forwards`, headers, payload: { internalPort: 3000 } })
  assert.match(res.json().error, /does not include port forwarding/)
})

test('domains: add, DNS check with a fake resolver, remove; platform domains refused', async () => {
  seed(); seedSaved(); domains._reset(); settings.sitesDomain = 'labs-sites.example'
  const dns = require('node:dns').promises
  const original = { txt: dns.resolveTxt, cname: dns.resolveCname }
  const app = await build()
  const headers = await signIn(app, 'dev-A')
  const base = `/api/panel/servers/${SRV_A}/domains`
  assert.equal((await app.inject({ method: 'POST', url: base, headers, payload: { hostname: 'x.labs-sites.example' } })).statusCode, 400)
  const created = await app.inject({ method: 'POST', url: base, headers, payload: { hostname: 'app.example.com', appPort: 3000 } })
  assert.equal(created.statusCode, 200, created.body)
  const view = j(created)
  assert.equal(view.status, 'pending')
  assert.match(view.records.routing.value, /\.labs-sites\.example$/)

  const nf = () => { const e = new Error('nf'); e.code = 'ENOTFOUND'; throw e }
  dns.resolveTxt = async (h) => { if (h === view.records.ownership.host) return [[view.records.ownership.value]]; return nf() }
  dns.resolveCname = async () => [view.records.routing.value]
  try {
    const checked = await app.inject({ method: 'POST', url: `${base}/${view.domainId}/check`, headers })
    assert.equal(j(checked).verified, true)
    assert.equal(j(checked).status, 'ready') // routed, but routing is not live: honest status
    settings.domainRoutingEnabled = true
    assert.equal(j(await app.inject({ method: 'POST', url: `${base}/${view.domainId}/check`, headers })).status, 'live')
  } finally { dns.resolveTxt = original.txt; dns.resolveCname = original.cname; settings.domainRoutingEnabled = false; settings.sitesDomain = '' }
  assert.equal((await app.inject({ method: 'DELETE', url: `${base}/${view.domainId}`, headers })).statusCode, 200)
})

// ── ssh keys ─────────────────────────────────────────────────────────
function ed25519 () {
  const t = Buffer.from('ssh-ed25519'); const k = crypto.randomBytes(32)
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
  return `ssh-ed25519 ${Buffer.concat([u32(t.length), t, u32(32), k]).toString('base64')} me`
}

test('ssh keys: add validates, syncs to running saved servers, never returns the key body, remove syncs again', async () => {
  seed(); seedSaved(); require('../lib/platform/ssh-keys')._reset(); const app = await build()
  const headers = await signIn(app, 'dev-A')
  assert.equal((await app.inject({ method: 'POST', url: '/api/panel/keys', headers, payload: { publicKey: 'garbage' } })).statusCode, 400)
  const added = await app.inject({ method: 'POST', url: '/api/panel/keys', headers, payload: { publicKey: ed25519(), label: 'laptop' } })
  assert.equal(added.statusCode, 200, added.body)
  assert.equal(j(added).sync.applied, 1)
  assert.deepEqual(synced, [SRV_A])
  assert.ok(!added.body.includes('ssh-ed25519 AAAA'))
  assert.equal(j(await app.inject({ method: 'GET', url: '/api/panel/keys', headers })).length, 1)
  synced.length = 0
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/panel/keys/${j(added).key.keyId}`, headers })).statusCode, 200)
  assert.deepEqual(synced, [SRV_A])
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/panel/keys/${j(added).key.keyId}`, headers })).statusCode, 404)
})

// ── tickets ──────────────────────────────────────────────────────────
test('tickets: open, list, reply, close; another account\'s ticket is 404', async () => {
  seed(); require('../lib/platform/tickets')._reset(); const app = await build()
  const a = await signIn(app, 'dev-A'); const b = await signIn(app, 'dev-B')
  const t = j(await app.inject({ method: 'POST', url: '/api/panel/tickets', headers: a, payload: { subject: 'Slow', body: 'my server is slow' } }))
  assert.equal(t.messages.length, 1)
  assert.equal((await app.inject({ method: 'GET', url: `/api/panel/tickets/${t.ticketId}`, headers: b })).statusCode, 404)
  assert.equal((await app.inject({ method: 'POST', url: `/api/panel/tickets/${t.ticketId}/reply`, headers: b, payload: { body: 'hi' } })).statusCode, 404)
  assert.equal(j(await app.inject({ method: 'POST', url: `/api/panel/tickets/${t.ticketId}/reply`, headers: a, payload: { body: 'more detail' } })).messages.length, 2)
  assert.equal(j(await app.inject({ method: 'POST', url: `/api/panel/tickets/${t.ticketId}/close`, headers: a })).status, 'closed')
  assert.equal(j(await app.inject({ method: 'GET', url: '/api/panel/tickets', headers: b })).length, 0)
})

// ── account ──────────────────────────────────────────────────────────
test('email: refused clearly when mail is not configured; works with a mail endpoint', async () => {
  seed(); const app = await build()
  const headers = await signIn(app, 'dev-A')
  const no = await app.inject({ method: 'POST', url: '/api/panel/account/email', headers, payload: { email: 'me@example.com' } })
  assert.equal(no.statusCode, 503); assert.match(no.json().error, /not set up/)

  process.env.MAIL_WEBHOOK_URL = 'https://mail.example/send'
  let sent
  outbound._setFetch(async (url, opts) => { sent = JSON.parse(opts.body); return { ok: true } })
  const yes = await app.inject({ method: 'POST', url: '/api/panel/account/email', headers, payload: { email: 'Me@Example.com' } })
  assert.equal(yes.statusCode, 200, yes.body)
  const code = sent.text.match(/\b(\d{6})\b/)[1]
  assert.ok(!yes.body.includes(code)) // the code goes by email only
  assert.equal((await app.inject({ method: 'POST', url: '/api/panel/account/email/confirm', headers, payload: { code: '000000' } })).statusCode, 400)
  const confirmed = await app.inject({ method: 'POST', url: '/api/panel/account/email/confirm', headers, payload: { code } })
  assert.equal(j(confirmed).email, 'me@example.com')
})

test('email: if the mail send fails the pending link is cleared', async () => {
  seed(); const app = await build()
  const headers = await signIn(app, 'dev-A')
  process.env.MAIL_WEBHOOK_URL = 'https://mail.example/send'
  outbound._setFetch(async () => ({ ok: false, status: 500 }))
  assert.equal((await app.inject({ method: 'POST', url: '/api/panel/account/email', headers, payload: { email: 'me@example.com' } })).statusCode, 503)
  assert.equal(j(await app.inject({ method: 'GET', url: '/api/panel/me', headers })).account.emailPending, null)
})

test('2FA setup via the API, then sign-in requires the code', async () => {
  seed(); const app = await build()
  const headers = await signIn(app, 'dev-A')
  const start = j(await app.inject({ method: 'POST', url: '/api/panel/account/2fa/start', headers }))
  assert.match(start.uri, /^otpauth:\/\/totp\//)
  assert.equal((await app.inject({ method: 'POST', url: '/api/panel/account/2fa/confirm', headers, payload: { code: '000000' } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: '/api/panel/account/2fa/confirm', headers, payload: { code: totp.code(start.secret) } })).statusCode, 200)
  const { code } = panelAuth.createPairingCode('dev-A')
  assert.equal(j(await app.inject({ method: 'POST', url: '/api/panel/signin', payload: { code } })).needsTotp, true)
})

test('account deletion: needs typed DELETE, is delayed, and can be cancelled', async () => {
  seed(); const app = await build()
  const headers = await signIn(app, 'dev-A')
  assert.equal((await app.inject({ method: 'POST', url: '/api/panel/account/delete', headers, payload: { confirm: 'yes' } })).statusCode, 400)
  const r = await app.inject({ method: 'POST', url: '/api/panel/account/delete', headers, payload: { confirm: 'DELETE' } })
  assert.equal(j(r).deletesAfterDays, 7)
  assert.equal(j(await app.inject({ method: 'GET', url: '/api/panel/me', headers })).account.status, 'deletion_requested')
  await app.inject({ method: 'POST', url: '/api/panel/account/delete/cancel', headers })
  assert.equal(j(await app.inject({ method: 'GET', url: '/api/panel/me', headers })).account.status, 'active')
})

test('activity shows only my own events; export has no secrets', async () => {
  seed(); seedSaved(); const app = await build()
  const a = await signIn(app, 'dev-A'); const b = await signIn(app, 'dev-B')
  await app.inject({ method: 'POST', url: `/api/panel/servers/${SRV_A}/backups`, headers: a })
  const mine = j(await app.inject({ method: 'GET', url: '/api/panel/activity', headers: a }))
  assert.ok(mine.some(e => e.action === 'backup.create'))
  const theirs = j(await app.inject({ method: 'GET', url: '/api/panel/activity', headers: b }))
  assert.ok(!theirs.some(e => e.action === 'backup.create'))

  const exp = await app.inject({ method: 'GET', url: '/api/panel/account/export', headers: a })
  assert.match(exp.headers['content-disposition'], /attachment/)
  for (const leak of ['TOPSECRET', 'SAVEDSECRET', 'privateKey', 'c-secret-id', 'OTHERSECRET', 'passwordHash', 'secret"']) assert.ok(!exp.body.includes(leak), leak)
})

test('rotate-key: needs ROTATE, saved servers only, signed in only; audited; response has no key', async () => {
  seed(); seedSaved(); const app = await build()
  const headers = await signIn(app, 'dev-A')
  const rotated = []
  const orig = keySync.rotateKey
  keySync.rotateKey = async (u) => { rotated.push(u); return { rotatedAt: 5 } }
  try {
    const url = `/api/panel/servers/${SRV_A}/rotate-key`
    assert.equal((await app.inject({ method: 'POST', url, headers, payload: { confirm: 'nope' } })).statusCode, 400)
    assert.equal(rotated.length, 0)
    const res = await app.inject({ method: 'POST', url, headers, payload: { confirm: 'ROTATE' } })
    assert.equal(res.statusCode, 200, res.body)
    assert.deepEqual(rotated, [SRV_A])
    assert.ok(!/privateKey|BEGIN/.test(res.body))
    assert.equal((await app.inject({ method: 'POST', url: `/api/panel/servers/${LAB_A}/rotate-key`, headers, payload: { confirm: 'ROTATE' } })).statusCode, 400) // free lab
    assert.equal((await app.inject({ method: 'POST', url: '/api/panel/servers/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee/rotate-key', headers, payload: { confirm: 'ROTATE' } })).statusCode, 404)
    assert.equal((await app.inject({ method: 'POST', url, payload: { confirm: 'ROTATE' } })).statusCode, 401)
  } finally { keySync.rotateKey = orig }
})
