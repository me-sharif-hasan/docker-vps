'use strict'

// The shipped app must keep working unchanged. These tests pin the contract
// it relies on: /labs/* request and response shapes, data files written by
// the previous backend version, and "new switches are all off by default".

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const Fastify = require('fastify')

process.env.JWT_SECRET = 'test-secret'
const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {} }

const UUID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const STUB = "const p=require.resolve('./auth');require.cache[p]={id:p,filename:p,loaded:true,exports:{}};"

// Run a snippet in a fresh process against a store dir holding OLD-format files.
function inFreshProcess (files, code) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compat-'))
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(body))
  const env = { PATH: process.env.PATH, LABS_STORE_DIR: dir, LABS_DATA_DIR: path.join(dir, 'data'), JWT_SECRET: 'x' }
  return JSON.parse(execFileSync(process.execPath, ['-e', STUB + code], { cwd: path.join(__dirname, '..'), env }).toString())
}

test('an old settings.json (none of the new keys) loads with every new switch OFF, old values kept', () => {
  const out = inFreshProcess({
    'settings.json': { skipDebugPackages: true, proDeviceIds: ['p1'], subscriberDeviceIds: ['s1'], freeSessionMinutes: 45, persistedLabsEnabled: true, rolloutStartedAt: '2026-01-01T00:00:00.000Z' }
  }, "const { settings: s } = require('./settings'); console.log(JSON.stringify(s))")
  assert.deepEqual([out.proDeviceIds, out.subscriberDeviceIds, out.freeSessionMinutes, out.persistedLabsEnabled], [['p1'], ['s1'], 45, true])
  for (const k of ['maintenanceMode', 'salesPaused', 'applyPlanLimits', 'portForwardingEnforced', 'domainRoutingEnabled', 'udpRequestsOpen', 'accountDeletionSweepEnabled', 'backupVerifyEnabled', 'requireDeviceHeader']) {
    assert.equal(out[k], false, k)
  }
  assert.equal(out.maxServers, null)
})

test('a persisted-labs.json written by the previous version loads; the key is still readable (no LABS_DATA_KEY set)', () => {
  const out = inFreshProcess({
    'persisted-labs.json': { 'dev-old': { deviceId: 'dev-old', uuid: UUID, containerId: 'c1', sshPort: 32100, projectId: 61000, publicKey: 'pub', privateKey: '-----BEGIN OLD KEY-----', state: 'running', createdAt: 1, lastSeenAt: 2, reclaimGraceStartedAt: null, snapshotKey: null } }
  }, `
    const store = require('./lib/persisted-lab-store')
    const r = store.findByUuid('${UUID}')
    const cm = require('./container-manager')
    const d = cm.getConnectionDetails('${UUID}')
    console.log(JSON.stringify({ state: r.state, key: r.privateKey, detailKey: d.privateKey, port: d.port || d.sshPort }))`)
  assert.equal(out.state, 'running')
  assert.equal(out.key, '-----BEGIN OLD KEY-----')
  assert.equal(out.detailKey, '-----BEGIN OLD KEY-----')
  assert.equal(out.port, 32100)
})

test('old verified-entitlements.json and lifetime-bandwidth.json still load', () => {
  const out = inFreshProcess({
    'verified-entitlements.json': { 'dev-old': { kind: 'subscription', productId: 'serverkit_pro_plus', purchaseToken: 'tok', verifiedAt: 1, active: true } },
    'lifetime-bandwidth.json': { [UUID]: { rxBytes: 5, txBytes: 6 } }
  }, `
    const v = require('./lib/verified-entitlement-store'); const b = require('./lib/lifetime-bandwidth-store')
    console.log(JSON.stringify({ v: v.get('dev-old') && v.get('dev-old').active, b: Object.keys(b).length > 0 }))`)
  assert.equal(out.v, true)
})

// ── route contract ───────────────────────────────────────────────────
const cm = require('../container-manager')
const calls = []
let provisionFailure = null
cm.provisionContainer = async (uuid, deviceId) => { if (provisionFailure) throw new Error(provisionFailure); calls.push(['provision', uuid, deviceId]); return { uuid, sshPort: 32200, user: 'labuser', privateKey: 'KEY', expiresAt: 123, timeRemainingSeconds: 60 } }
cm.destroyContainer = async (uuid) => { calls.push(['destroy', uuid]); return { destroyed: true } }
cm.getConnectionDetails = (uuid) => ({ uuid, port: 32200, user: 'labuser', privateKey: 'KEY' })
cm.isUuidConflict = () => false
const { settings } = require('../settings')

async function app () { const a = Fastify(); await a.register(require('../routes/labs-routes')); return a }

test('provision accepts the old body (with and without deviceId) and returns the old response shape', async () => {
  const a = await app()
  for (const payload of [{ uuid: UUID, deviceId: 'dev-old' }, { uuid: UUID }]) {
    const res = await a.inject({ method: 'POST', url: '/labs/provision', payload })
    assert.equal(res.statusCode, 200, res.body)
    const d = res.json().data
    assert.equal(res.json().success, true)
    for (const k of ['uuid', 'host', 'sshPort', 'user', 'privateKey', 'expiresAt', 'timeRemainingSeconds', 'connectCommand', 'message']) assert.ok(k in d, k)
  }
})

test('GET and DELETE /labs/:uuid work with only a bearer token (no x-device-id) while the switch is off', async () => {
  const a = await app()
  assert.equal(settings.requireDeviceHeader, false)
  const g = await a.inject({ method: 'GET', url: `/labs/${UUID}` })
  assert.equal(g.statusCode, 200); assert.equal(g.json().data.privateKey, 'KEY'); assert.match(g.json().data.connectCommand, /^ssh -i/)
  assert.equal((await a.inject({ method: 'DELETE', url: `/labs/${UUID}` })).statusCode, 200)
})

test('old status mapping is intact: banned 403, capacity 503, conflict 409, other 500', async () => {
  const a = await app()
  try {
    for (const [msg, code] of [['Device is banned', 403], ['Maximum concurrent sessions reached', 503], ['already exists', 409], ['boom', 500]]) {
      provisionFailure = msg
      assert.equal((await a.inject({ method: 'POST', url: '/labs/provision', payload: { uuid: UUID } })).statusCode, code, msg)
    }
  } finally { provisionFailure = null }
})

test('maintenance and sales gates use wording the old app already handles (503 "Maximum concurrent")', () => {
  const gates = require('../lib/platform/gates')
  assert.throws(() => gates.assertAcceptingNew({ maintenanceMode: true }, 'lab'), /Maximum concurrent/)
  assert.doesNotThrow(() => gates.assertAcceptingNew({ maintenanceMode: false, salesPaused: false, maxServers: null }, 'lab'))
})
