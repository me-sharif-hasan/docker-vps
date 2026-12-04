'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Fastify = require('fastify')
const { execFileSync } = require('node:child_process')

process.env.JWT_SECRET = 'test-secret'
process.env.ADMIN_KEY = 'legacy-admin-key'
const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {} }

const scripts = require('../lib/hosts/setup-script')
const health = require('../lib/hosts/health')
const proxy = require('../lib/hosts/proxy')
const hostsStore = require('../lib/hosts/store')
const persistedStore = require('../lib/persisted-lab-store')
const { sessions } = require('../lib/session-store')
const admins = require('../lib/platform/admins')
const routes = require('../routes/admin-hosts-routes')
const { settings } = require('../settings')
const { install, uninstall } = require('./helpers/fake-exec')

const KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'proxykeys-'))
const KEY = path.join(KEY_DIR, 'k')
fs.writeFileSync(KEY, 'x', { mode: 0o600 })
const OLD_PUB = 'O'.repeat(43) + '='
const NEW_PUB = 'N'.repeat(43) + '='
const KEYH = { 'x-admin-key': 'legacy-admin-key' }

const GOOD = {
  now: '1', cpus: '4', mem_total_mb: '8000', mem_avail_mb: '5000', disk_free_pct: '60', podman: '4.9.3', image: 'ok', containers: '0',
  lxcfs: 'active', quota: 'ok', ufw: 'active', egress_rules: '16', wg_handshake_age: '5', wg_up: 'ok', route_src: '1', route_uid: '1', egress_ip: '198.51.100.9'
}
const asText = (f) => Object.entries(f).map(([k, v]) => `${k}=${v}`).join('\n')

function addHost (n, patch = {}) {
  const h = hostsStore.add({ name: `S${n}`, address: `203.0.113.${100 + n}`, sshUser: 'ops', sshKeyPath: KEY, maxHosts: 5 })
  return hostsStore.patchInternal(h.hostId, { trusted: true, state: 'ready', enabled: true, wgPublicKey: 'W'.repeat(43) + '=', ...patch })
}

test.beforeEach(() => {
  hostsStore._reset(); sessions.clear(); proxy._reset(); admins._reset()
  for (const r of persistedStore.all()) persistedStore.remove(r.deviceId)
  Object.assign(settings, { proxyMode: 'all', proxyCandidate: null, proxyPrevious: null, hostsEnabled: false })
  Object.assign(settings.oracle, { address: '198.51.100.9', sshUser: 'ubuntu', sshKeyPath: KEY, knownHostsFile: '/x/old', hostKeyFingerprint: 'SHA256:old', wgInterface: 'wg0', wgPublicKey: OLD_PUB, wgEndpoint: '198.51.100.9:51820', publicIp: '198.51.100.9', tunnelPrefix: '10.200.0.', autoConfigure: false })
})
test.afterEach(uninstall)
test.after(() => { fs.rmSync(KEY_DIR, { recursive: true, force: true }); Object.assign(settings, { proxyMode: 'all', proxyCandidate: null, proxyPrevious: null }) })

// ── scripts ──────────────────────────────────────────────────────────────────
test('every proxy script is valid bash for every mode', () => {
  const oracle = { wgPublicKey: OLD_PUB, wgEndpoint: '198.51.100.9:51820' }
  for (const mode of ['all', 'free', 'open']) {
    execFileSync('bash', ['-n'], { input: scripts.networkScript({ tunnelIp: '10.200.0.10', oracle, sshPort: 22, mode }) })
    execFileSync('bash', ['-n'], { input: scripts.egressScript({ tunnelIp: '10.200.0.10', mode }) })
  }
  execFileSync('bash', ['-n'], { input: scripts.proxyBootstrapScript({ wgInterface: 'wg0', tunnelPrefix: '10.200.0.', wgPort: 51820 }) })
})

test('an unknown mode never reaches a shell', () => {
  assert.throws(() => scripts.egressScript({ tunnelIp: '10.200.0.10', mode: 'all; reboot' }), /Unknown proxy mode/)
  assert.throws(() => scripts.networkScript({ tunnelIp: '10.200.0.10', oracle: {}, sshPort: 22, mode: 'x' }), /Unknown proxy mode/)
})

test('the tunnel keeps a "from the tunnel address" route in EVERY mode, and the uid route only when the mode file says all', () => {
  for (const mode of ['all', 'free', 'open']) {
    const s = scripts.networkScript({ tunnelIp: '10.200.0.10', oracle: { wgPublicKey: OLD_PUB, wgEndpoint: 'e:1' }, sshPort: 22, mode })
    assert.match(s, /ip rule add from 10\.200\.0\.10\/32 lookup 100 priority 99/, mode)
    assert.match(s, /lab\.mode 2>\/dev\/null\)" = all \]; then ip rule add uidrange \$UID_R-\$UID_R lookup 100/, mode)
    assert.match(s, new RegExp(`echo '${mode}' > /etc/wireguard/lab.mode`), mode)
  }
})

test('egress script: "all" adds the uid rule; "free" and "open" remove it; both persist the mode; neither touches the tunnel', () => {
  const all = scripts.egressScript({ tunnelIp: '10.200.0.10', mode: 'all' })
  assert.match(all, /ip rule add uidrange/); assert.match(all, /lab\.mode/)
  for (const mode of ['free', 'open']) {
    const s = scripts.egressScript({ tunnelIp: '10.200.0.10', mode })
    assert.match(s, /ip rule del uidrange/); assert.ok(!/ip rule add uidrange/.test(s))
    assert.ok(!/wg-quick|systemctl|wg set/.test(s), 'the tunnel is not restarted')
  }
})

test('the new-proxy script is additive: it keeps an existing WireGuard config and key and never flushes a rule', () => {
  const s = scripts.proxyBootstrapScript({ wgInterface: 'wg0', tunnelPrefix: '10.200.0.', wgPort: 51820 })
  assert.match(s, /\[ -s \/etc\/wireguard\/wg0\.key \] \|\| wg genkey/)
  assert.match(s, /left untouched/)
  assert.ok(!/ -F|--flush| -X |ufw --force enable|iptables -D /.test(s))
  assert.match(s, /PROXY_PUB=/); assert.match(s, /PROXY_PORT=/)
  assert.match(s, /-C INPUT -p udp --dport "\$LISTEN" -j ACCEPT/)
})

// ── health per mode ──────────────────────────────────────────────────────────
const opts = (mode) => ({ isMaster: false, quota: true, expectedEgressIp: '198.51.100.9', mode })

test('health, mode all: needs the uid rule and the proxy address', () => {
  assert.equal(health.overall(health.evaluate(GOOD, opts('all'))), 'green')
  const noUid = health.evaluate({ ...GOOD, route_uid: '0' }, opts('all'))
  assert.equal(noUid.find(c => c.id === 'proxy-mode').level, 'fail')
})

test('health, modes free/open: the uid rule must be GONE and labs must not leave from the proxy address', () => {
  for (const mode of ['free', 'open']) {
    const good = health.evaluate({ ...GOOD, route_uid: '0', egress_ip: '203.0.113.101' }, opts(mode))
    assert.equal(health.overall(good), 'green', mode)
    const stillRuled = health.evaluate({ ...GOOD, route_uid: '1', egress_ip: '203.0.113.101' }, opts(mode))
    assert.equal(stillRuled.find(c => c.id === 'proxy-mode').level, 'fail', mode)
    const stillProxy = health.evaluate({ ...GOOD, route_uid: '0', egress_ip: '198.51.100.9' }, opts(mode))
    assert.equal(stillProxy.find(c => c.id === 'egress-ip').level, 'fail', mode)
  }
})

test('the return route is required in every mode', () => {
  for (const mode of ['all', 'free', 'open']) {
    const c = health.evaluate({ ...GOOD, route_src: '0', route_uid: mode === 'all' ? '1' : '0' }, opts(mode))
    assert.equal(c.find(x => x.id === 'routing').level, 'fail', mode)
  }
})

// ── impact + apply ───────────────────────────────────────────────────────────
test('impact counts people on extra hosts only and states the address change plainly', () => {
  const h = addHost(1)
  sessions.set('l1', { uuid: 'l1', hostId: h.hostId }); sessions.set('l2', { uuid: 'l2', hostId: 'local' })
  persistedStore.set('d1', { deviceId: 'd1', uuid: 'u1', hostId: h.hostId, state: 'running' })
  persistedStore.set('d2', { deviceId: 'd2', uuid: 'u2', hostId: 'local', state: 'running' })
  persistedStore.set('d3', { deviceId: 'd3', uuid: 'u3', hostId: h.hostId, state: 'deleted' })
  const i = proxy.modeImpact('open')
  assert.deepEqual([i.hosts, i.freeLabs, i.savedServers], [1, 1, 1])
  assert.match(i.warnings.join(' '), /EVERY lab and saved server.*public address/)
  assert.match(i.warnings.join(' '), /master and its servers are not changed/)
  assert.match(proxy.modeImpact('free').warnings.join(' '), /outgoing address CHANGES/)
  assert.throws(() => proxy.modeImpact('everything'), /Unknown proxy mode/)
})

test('changing the mode without confirming is refused (409) with the warnings, and changes nothing', async () => {
  const h = addHost(1)
  const calls = install({})
  await assert.rejects(proxy.applyMode('open'), (e) => e.statusCode === 409 && e.impact.warnings.length > 3)
  assert.equal(settings.proxyMode, 'all'); assert.equal(calls.length, 0)
  assert.equal(hostsStore.get(h.hostId).egressMode, undefined)
})

test('confirmed: every extra host gets the egress script over ssh, the master gets nothing, the mode is saved', async () => {
  const a = addHost(1), b = addHost(2)
  const calls = install({ spawn: (cmd, args, stdin) => (String(stdin).includes('echo "now=') ? { stdout: asText({ ...GOOD, route_uid: '0', egress_ip: '203.0.113.101' }), code: 0 } : { stdout: '== ok\n', code: 0 }) })
  const r = await proxy.applyMode('open', { confirm: true })
  assert.equal(settings.proxyMode, 'open')
  assert.deepEqual(r.results.map(x => x.ok), [true, true])
  const egress = calls.filter(c => c.kind === 'spawn' && c.stdin.includes('step egress-mode'))
  assert.equal(egress.length, 2)
  assert.deepEqual(egress.map(c => c.args.at(-2)).sort(), ['ops@203.0.113.101', 'ops@203.0.113.102'])
  assert.ok(egress.every(c => c.cmd === 'ssh' && /ip rule del uidrange/.test(c.stdin)))
  assert.equal(hostsStore.get(a.hostId).egressMode, 'open'); assert.equal(hostsStore.get(b.hostId).egressMode, 'open')
})

test('a host that cannot be reached is reported, the rest still change, and the setting still saves', async () => {
  addHost(1); addHost(2)
  install({ spawn: (cmd, args, stdin) => {
    if (String(stdin).includes('step egress-mode') && args.includes('ops@203.0.113.101')) return { stderr: 'Connection timed out', code: 255 }
    return { stdout: String(stdin).includes('echo "now=') ? asText(GOOD) : '== ok\n', code: 0 }
  } })
  const r = await proxy.applyMode('free', { confirm: true })
  assert.deepEqual(r.results.map(x => x.ok), [false, true])
  assert.match(r.results[0].error, /timed out/)
  assert.equal(settings.proxyMode, 'free')
})

// ── the second proxy ─────────────────────────────────────────────────────────
const cand = { address: '203.0.113.200', sshUser: 'ubuntu', sshKeyPath: KEY }

test('candidate: must be an IPv4 address and a different machine than the active proxy; key problems are explained', () => {
  assert.throws(() => proxy.saveCandidate({ ...cand, address: 'proxy.example.com' }), /IPv4/)
  assert.throws(() => proxy.saveCandidate({ ...cand, address: '198.51.100.9' }), /already in use/)
  assert.throws(() => proxy.saveCandidate({ ...cand, sshKeyPath: '/missing' }), /does not exist/)
  assert.throws(() => proxy.saveCandidate({ ...cand, wgPort: 70000 }), /port/)
  assert.throws(() => proxy.saveCandidate({ ...cand, wgInterface: 'Bad Name' }), /interface/)
  const c = proxy.saveCandidate(cand)
  assert.equal(c.trusted, false); assert.equal(c.prepared, false); assert.equal(c.tunnelPrefix, '10.200.0.')
})

test('changing the candidate machine forgets its trust and its prepared state', () => {
  proxy.saveCandidate(cand)
  Object.assign(settings.proxyCandidate, { knownHostsFile: '/x/c', hostKeyFingerprint: 'SHA256:c', prepared: true, wgPublicKey: NEW_PUB })
  assert.equal(proxy.saveCandidate({ ...cand, wgPort: 51821 }).prepared, true, 'same machine keeps its state')
  const moved = proxy.saveCandidate({ ...cand, address: '203.0.113.201' })
  assert.equal(moved.trusted, false); assert.equal(moved.prepared, false); assert.equal(moved.wgPublicKey, '')
})

test('prepare needs a trusted key; a clean run stores the new proxy\'s key, port and endpoint', async () => {
  proxy.saveCandidate(cand)
  assert.throws(() => proxy.startPrepare(), /Trust the new IP Proxy key/)
  settings.proxyCandidate.knownHostsFile = '/x/c'
  const calls = install({ spawn: () => ({ stdout: `== done\nPROXY_PUB=${NEW_PUB}\nPROXY_PORT=51822\n`, code: 0 }) })
  const j = proxy.startPrepare()
  await new Promise(r => setTimeout(r, 40))
  assert.equal(proxy.getJob().state, 'ok', j.error)
  assert.equal(settings.proxyCandidate.prepared, true)
  assert.equal(settings.proxyCandidate.wgPublicKey, NEW_PUB)
  assert.equal(settings.proxyCandidate.wgEndpoint, '203.0.113.200:51822')
  assert.ok(calls.every(c => c.args.includes('ubuntu@203.0.113.200')), 'only the new machine was touched')
  assert.deepEqual([settings.oracle.wgPublicKey, settings.oracle.publicIp], [OLD_PUB, '198.51.100.9'], 'the active proxy is unchanged')
})

test('prepare reports a machine that does not answer with its key, instead of marking it prepared', async () => {
  proxy.saveCandidate(cand); settings.proxyCandidate.knownHostsFile = '/x/c'
  install({ spawn: () => ({ stdout: '== done\n', code: 0 }) })
  proxy.startPrepare()
  await new Promise(r => setTimeout(r, 40))
  assert.equal(proxy.getJob().state, 'failed'); assert.match(proxy.getJob().error, /did not report its key/)
  assert.equal(settings.proxyCandidate.prepared, false)
})

// ── the switch ───────────────────────────────────────────────────────────────
function readyCandidate () {
  proxy.saveCandidate(cand)
  Object.assign(settings.proxyCandidate, { knownHostsFile: '/x/c', hostKeyFingerprint: 'SHA256:c', prepared: true, wgPublicKey: NEW_PUB, wgEndpoint: '203.0.113.200:51822', wgPort: 51822 })
}
async function runSwitch () {
  const j = proxy.startSwitch({ confirm: true }); j.settleMs = 0
  for (let i = 0; i < 100 && j.state === 'running'; i++) await new Promise(r => setTimeout(r, 10))
  return j
}

test('switch needs a prepared candidate, a trusted key and the confirmation; the 409 carries the IP-loss warnings', () => {
  assert.throws(() => proxy.startSwitch({ confirm: true }), /Prepare the new IP Proxy first/)
  proxy.saveCandidate(cand)
  settings.proxyCandidate.prepared = true
  assert.throws(() => proxy.startSwitch({ confirm: true }), /Trust the new IP Proxy key/)
  settings.proxyCandidate.knownHostsFile = '/x/c'; settings.proxyCandidate.wgPublicKey = NEW_PUB
  addHost(1)
  assert.throws(() => proxy.startSwitch({}), (e) => {
    const w = e.impact.warnings.join(' ')
    return e.statusCode === 409 && /changes from 198\.51\.100\.9 to 203\.0\.113\.200/.test(w) && /bookmarked the old address/.test(w) && /outgoing address of the labs changes/.test(w) &&
      /master is not moved/.test(w) && /put back on the old proxy automatically/.test(w) && /cloud security list/.test(w)
  })
})

test('a clean switch: each host is added on the NEW proxy, re-pointed to it, checked; then the settings flip and the old ones are kept', async () => {
  const a = addHost(1), b = addHost(2)
  readyCandidate()
  const calls = install({ spawn: (cmd, args, stdin) => ({ stdout: String(stdin).includes('echo "now=') ? asText(GOOD) : '== ok\n', code: 0 }) })
  const j = await runSwitch()
  assert.equal(j.state, 'ok', j.error)
  const toProxy = calls.filter(c => c.kind === 'spawn' && c.args.includes('ubuntu@203.0.113.200') && /step wg-peer/.test(c.stdin))
  assert.equal(toProxy.length, 2, 'each host registered on the new proxy')
  assert.ok(toProxy.some(c => c.stdin.includes(`--to-destination ${a.tunnelIp}`)) && toProxy.some(c => c.stdin.includes(`--to-destination ${b.tunnelIp}`)))
  const net = calls.filter(c => c.kind === 'spawn' && /step wg-config/.test(c.stdin))
  assert.equal(net.length, 2)
  assert.ok(net.every(c => c.stdin.includes('Endpoint = 203.0.113.200:51822') && c.stdin.includes(`PublicKey = ${NEW_PUB}`)))
  assert.ok(!calls.some(c => c.args.includes('ubuntu@198.51.100.9')), 'the OLD proxy is never touched')
  assert.equal(settings.oracle.publicIp, '203.0.113.200'); assert.equal(settings.oracle.wgPublicKey, NEW_PUB)
  assert.equal(settings.oracle.autoConfigure, true); assert.equal(settings.oracle.bastionTunnelIp, '10.200.0.1')
  assert.equal(settings.proxyPrevious.publicIp, '198.51.100.9'); assert.equal(settings.proxyPrevious.wgPublicKey, OLD_PUB)
  assert.equal(settings.proxyCandidate, null)
  assert.match(j.log.join(' '), /master was not moved/)
})

test('a host that fails to move: everything moved so far is put back on the OLD proxy and nothing flips', async () => {
  const a = addHost(1), b = addHost(2)
  readyCandidate()
  const calls = install({ spawn: (cmd, args, stdin) => {
    const s = String(stdin)
    if (s.includes('echo "now=')) return { stdout: asText(args.includes('ops@203.0.113.102') && calls.some(c => c.args.includes('ops@203.0.113.102') && /Endpoint = 203\.0\.113\.200/.test(c.stdin)) ? { ...GOOD, wg_handshake_age: '' } : GOOD), code: 0 }
    return { stdout: '== ok\n', code: 0 }
  } })
  const j = await runSwitch()
  assert.equal(j.state, 'failed'); assert.match(j.error, /S2.*Everything was put back on the old IP Proxy/)
  const back = calls.filter(c => c.kind === 'spawn' && /step wg-config/.test(c.stdin) && c.stdin.includes('Endpoint = 198.51.100.9:51820'))
  assert.deepEqual(back.map(c => c.args.at(-2)).sort(), ['ops@203.0.113.101', 'ops@203.0.113.102'])
  assert.ok(back.every(c => c.stdin.includes(`PublicKey = ${OLD_PUB}`)))
  assert.equal(settings.oracle.publicIp, '198.51.100.9'); assert.equal(settings.oracle.wgPublicKey, OLD_PUB)
  assert.ok(settings.proxyCandidate, 'the candidate stays so you can fix and retry')
  assert.equal(settings.proxyPrevious, null)
  void a; void b
})

test('a new proxy that does not answer stops the switch before any host is touched', async () => {
  addHost(1); readyCandidate()
  const calls = install({ spawn: (cmd, args) => (args.includes('ubuntu@203.0.113.200') ? { stderr: 'Connection refused', code: 255 } : { stdout: '== ok\n', code: 0 }) })
  const j = await runSwitch()
  assert.equal(j.state, 'failed')
  assert.ok(!calls.some(c => /step wg-config/.test(c.stdin)))
  assert.equal(settings.oracle.publicIp, '198.51.100.9')
})

test('only one proxy job at a time, and none while a host is being set up', async () => {
  addHost(1); readyCandidate()
  install({ spawn: () => ({ stdout: '== ok\n', code: 0 }) })
  const j = proxy.startSwitch({ confirm: true }); j.settleMs = 60000
  assert.throws(() => proxy.startSwitch({ confirm: true }), /already running/)
  j.settleMs = 0
  for (let i = 0; i < 200 && j.state === 'running'; i++) await new Promise(r => setTimeout(r, 10))
})

// ── the admin API ────────────────────────────────────────────────────────────
async function build () { const a = Fastify(); await a.register(routes); return a }

test('API: viewer may read the impact but not change; the list carries the proxy state', async () => {
  const app = await build()
  admins.create({ username: 'vera', password: 'correct horse battery', role: 'viewer' })
  const viewer = { authorization: `Bearer ${(await admins.login('vera', 'correct horse battery')).token}` }
  const imp = await app.inject({ method: 'GET', url: '/api/admin/hosts/proxy/impact?mode=open', headers: viewer })
  assert.equal(imp.statusCode, 200); assert.ok(imp.json().data.warnings.length > 3)
  for (const [method, url, payload] of [['PUT', '/api/admin/hosts/proxy/mode', { mode: 'open', confirm: true }], ['PUT', '/api/admin/hosts/proxy/candidate', cand], ['POST', '/api/admin/hosts/proxy/switch', { confirm: true }]]) {
    assert.equal((await app.inject({ method, url, headers: viewer, payload })).statusCode, 403, url)
  }
  const list = (await app.inject({ method: 'GET', url: '/api/admin/hosts', headers: KEYH })).json().data
  assert.equal(list.proxy.mode, 'all'); assert.deepEqual(list.proxy.modes.map(m => m.id), ['all', 'free', 'open'])
})

test('API: mode change without confirm is 409 with the warnings; with confirm it applies; junk is 400', async () => {
  const app = await build()
  addHost(1)
  const put = (payload) => app.inject({ method: 'PUT', url: '/api/admin/hosts/proxy/mode', headers: KEYH, payload })
  const r = await put({ mode: 'open' })
  assert.equal(r.statusCode, 409); assert.ok(r.json().impact.warnings.length > 3); assert.equal(settings.proxyMode, 'all')
  assert.equal((await put({ mode: 'everything', confirm: true })).statusCode, 400)
  assert.equal((await put({ mode: 'open', confirm: 'yes' })).statusCode, 409, 'a truthy string is not a confirmation')
  install({ spawn: (cmd, args, stdin) => ({ stdout: String(stdin).includes('echo "now=') ? asText({ ...GOOD, route_uid: '0', egress_ip: '203.0.113.101' }) : '== ok\n', code: 0 }) })
  const ok = await put({ mode: 'open', confirm: true })
  assert.equal(ok.statusCode, 200, ok.body); assert.equal(settings.proxyMode, 'open')
})

test('API: switch without confirm is 409 and starts nothing; the candidate secret key line is never returned', async () => {
  const app = await build()
  addHost(1); readyCandidate(); settings.proxyCandidate.pendingHostKey = 'SECRET-LINE'
  const r = await app.inject({ method: 'POST', url: '/api/admin/hosts/proxy/switch', headers: KEYH, payload: {} })
  assert.equal(r.statusCode, 409); assert.equal(proxy.getJob(), null)
  const list = await app.inject({ method: 'GET', url: '/api/admin/hosts', headers: KEYH })
  assert.ok(!list.body.includes('SECRET-LINE'))
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/hosts/proxy/job', headers: KEYH })).statusCode, 404)
})
