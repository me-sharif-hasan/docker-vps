'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {} }

const health = require('../lib/hosts/health')
const setup = require('../lib/hosts/setup')
const scripts = require('../lib/hosts/setup-script')
const hostsStore = require('../lib/hosts/store')
const hostExec = require('../lib/hosts/exec')
const { settings } = require('../settings')
const { install, uninstall } = require('./helpers/fake-exec')

const KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'setupkeys-'))
const KEY = path.join(KEY_DIR, 'k')
fs.writeFileSync(KEY, 'x', { mode: 0o600 })
const ORACLE_PUB = 'A'.repeat(43) + '='

const GOOD = {
  now: '1', cpus: '4', mem_total_mb: '8000', mem_avail_mb: '5000', disk_free_pct: '60', podman: '4.9.3', image: 'ok', containers: '2',
  lxcfs: 'active', quota: 'ok', ufw: 'active', egress_rules: '16', wg_handshake_age: '20', wg_up: 'ok', route_src: '1', route_uid: '1', ipv6_block: '1', egress_ip: '198.51.100.9'
}
const asText = (f) => Object.entries(f).map(([k, v]) => `${k}=${v}`).join('\n')

test.beforeEach(() => {
  hostsStore._reset()
  setup._jobs.clear()
  Object.assign(settings.oracle, { publicIp: '198.51.100.9', wgPublicKey: ORACLE_PUB, wgEndpoint: '198.51.100.9:51820', wgInterface: 'wg0', tunnelPrefix: '10.200.0.', autoConfigure: false, knownHostsFile: '', hostKeyFingerprint: '', address: '', sshUser: '', sshKeyPath: '' })
})
test.afterEach(uninstall)
test.after(() => { fs.rmSync(KEY_DIR, { recursive: true, force: true }) })

function newHost (patch = {}) {
  const h = hostsStore.add({ name: 'S1', address: '203.0.113.60', sshUser: 'ops', sshKeyPath: KEY, maxHosts: 5 })
  fs.writeFileSync(h.knownHostsFile, '203.0.113.60 ssh-ed25519 AAAA\n')
  return hostsStore.patchInternal(h.hostId, { trusted: true, state: 'trusted', ...patch })
}

// ── health ───────────────────────────────────────────────────────────
test('parseFacts reads key=value lines and ignores noise', () => {
  assert.deepEqual(health.parseFacts('a=1\nnoise\nb_c=two words\n\nX=bad'), { a: '1', b_c: 'two words' })
})

test('a fully healthy slave is green and every check passes', () => {
  const checks = health.evaluate(GOOD, { isMaster: false, quota: true, expectedEgressIp: '198.51.100.9' })
  assert.equal(health.overall(checks), 'green')
  assert.ok(checks.find(c => c.id === 'handshake') && checks.find(c => c.id === 'egress-ip'))
})

test('each real fault turns the host red, with a reason a person can act on', () => {
  const faults = [
    [{ podman: 'FAIL' }, 'podman'], [{ image: 'missing' }, 'image'], [{ lxcfs: 'inactive' }, 'lxcfs'], [{ quota: 'missing' }, 'quota'],
    [{ ufw: 'inactive' }, 'firewall'], [{ egress_rules: '3' }, 'abuse-blocks'], [{ wg_up: 'down' }, 'tunnel'],
    [{ wg_handshake_age: '900' }, 'handshake'], [{ wg_handshake_age: '' }, 'handshake'], [{ route_src: '0' }, 'routing'],
    [{ egress_ip: '203.0.113.60' }, 'egress-ip'], [{ disk_free_pct: '2' }, 'disk']
  ]
  for (const [patch, id] of faults) {
    const checks = health.evaluate({ ...GOOD, ...patch }, { isMaster: false, quota: true, expectedEgressIp: '198.51.100.9' })
    const c = checks.find(x => x.id === id)
    assert.equal(c.level, 'fail', `${id} should fail`)
    assert.equal(health.overall(checks), 'red', id)
    assert.ok(c.detail.length > 0, `${id} needs an explanation`)
  }
})

test('low disk is amber; quota switched off is amber; unset IP Proxy IP cannot confirm masking (amber)', () => {
  assert.equal(health.overall(health.evaluate({ ...GOOD, disk_free_pct: '10' }, { isMaster: false, quota: true, expectedEgressIp: '198.51.100.9' })), 'amber')
  assert.equal(health.overall(health.evaluate({ ...GOOD, quota: 'missing' }, { isMaster: false, quota: false, expectedEgressIp: '198.51.100.9' })), 'amber')
  assert.equal(health.overall(health.evaluate(GOOD, { isMaster: false, quota: true, expectedEgressIp: '' })), 'amber')
})

test('the master is not asked about the tunnel', () => {
  const checks = health.evaluate({ ...GOOD, wg_up: undefined, wg_handshake_age: undefined }, { isMaster: true, quota: true })
  assert.ok(!checks.some(c => ['tunnel', 'handshake', 'routing', 'egress-ip'].includes(c.id)))
  assert.equal(health.overall(checks), 'green')
})

test('checkHost runs ONE script over ssh, stores the result and learns the core count', async () => {
  const h = newHost({ state: 'ready' })
  const calls = install({ spawn: () => ({ stdout: asText(GOOD), code: 0 }) })
  const r = await health.checkHost(h)
  assert.equal(calls.length, 1)
  assert.equal(r.status, 'green')
  const stored = hostsStore.get(h.hostId)
  assert.equal(stored.health.status, 'green'); assert.equal(stored.cpuCount, 4)
})

test('an unreachable host is red with an "ssh" failure, not an exception', async () => {
  const h = newHost({ state: 'ready' })
  install({ spawn: () => ({ stderr: 'ssh: connect to host port 22: Connection timed out', code: 255 }) })
  const r = await health.checkHost(h)
  assert.equal(r.status, 'red')
  assert.equal(r.checks[0].id, 'ssh'); assert.match(r.checks[0].detail, /timed out/)
})

test('summary is "unknown" before any check, and takes the worst host afterwards', async () => {
  assert.equal(health.summary().status, 'unknown')
  const h = newHost({ state: 'ready' })
  hostsStore.patchInternal(h.hostId, { health: { at: Date.now(), status: 'red', checks: [] } })
  health._masterHealth.value = { at: Date.now(), status: 'green', checks: [] }
  assert.equal(health.summary().status, 'red')
  health._masterHealth.value = null
})

// ── scripts ──────────────────────────────────────────────────────────
test('every generated script is valid bash', () => {
  const host = { name: 'S1', hostId: 'h-1', wgPublicKey: ORACLE_PUB, tunnelIp: '10.200.0.10', portStart: 33001, portEnd: 34000 }
  const oracle = { wgInterface: 'wg0', tunnelPrefix: '10.200.0.', wgPublicKey: ORACLE_PUB, wgEndpoint: '198.51.100.9:51820' }
  const all = {
    systemQuota: scripts.systemScript({ sshUser: 'ops', quota: true }),
    systemNoQuota: scripts.systemScript({ sshUser: 'ops', quota: false }),
    key: scripts.wgKeyScript(),
    network: scripts.networkScript({ tunnelIp: '10.200.0.10', oracle, sshPort: 22 }),
    oracle: scripts.oracleScript({ host, oracle }),
    healthSlave: scripts.healthScript({ isMaster: false, quota: true }),
    healthMaster: scripts.healthScript({ isMaster: true, quota: true })
  }
  for (const [name, body] of Object.entries(all)) {
    execFileSync('bash', ['-n'], { input: body })
    assert.ok(body.length > 50, name)
  }
})

test('the network script routes ONLY the runner user through the tunnel and does not take over the default route', () => {
  const s = scripts.networkScript({ tunnelIp: '10.200.0.10', oracle: { wgPublicKey: ORACLE_PUB, wgEndpoint: '198.51.100.9:51820' }, sshPort: 2222 })
  assert.match(s, /Table = off/)
  assert.match(s, /ip rule add uidrange "\$UID_R-\$UID_R" lookup 100/)
  assert.match(s, /AllowedIPs = 0\.0\.0\.0\/0/)
  assert.match(s, /TCPMSS --clamp-mss-to-pmtu/)
  assert.match(s, /ip6tables-legacy -A OUTPUT -m owner --uid-owner labrunner -j REJECT/)
  assert.ok(!s.includes('-C OUTPUT')) // -C lies on iptables 1.8.9
  assert.match(s, /ip route replace blackhole default table 100/) // fails closed
  assert.match(s, /systemctl enable serverkit-labs-egress\.service/) // survives a reboot
  assert.ok(!/ip rule del from/.test(s))
  assert.match(s, /ufw allow 2222\/tcp/) // never locks the master out of its own ssh port
  assert.ok(s.indexOf('ufw allow 2222/tcp') < s.indexOf('ufw --force enable'))
})

test('the system script prepares a blank machine: packages, runner, limits delegation, its own lab disk', () => {
  const s = scripts.systemScript({ quota: true, arch: 'x86_64' })
  assert.match(s, /id labrunner .*\|\| useradd/)
  assert.match(s, /Delegate=cpu cpuset io memory pids/)
  assert.match(s, /fallocate -l/)
  assert.match(s, /mkfs\.xfs/)
  assert.match(s, /loop,prjquota,nofail/)
  assert.match(s, /left untouched/) // never reformats something already mounted
  assert.match(s, /uname -m\)" = 'x86_64'/)
  assert.match(scripts.systemScript({ quota: true, diskGb: 80 }), /SIZE=80;/)
})

test('the first-boot script installs only the public key and creates the master login', () => {
  const s = scripts.bootstrapScript({ publicKey: "ssh-ed25519 AAAAC3 serverkit-master" })
  execFileSync('bash', ['-n'], { input: s })
  assert.ok(s.startsWith('#!/bin/bash')) // usable as cloud-init user data
  assert.match(s, /KEY='ssh-ed25519 AAAAC3 serverkit-master'/)
  assert.match(s, /useradd -m -s \/bin\/bash skadmin/)
  assert.match(s, /ssh_host_ed25519_key\.pub/)
  assert.ok(!/PRIVATE KEY/.test(s))
})

test('without quotas the storage step does not demand an XFS disk', () => {
  const s = scripts.systemScript({ quota: false })
  assert.ok(!/mkfs\.xfs -q/.test(s))
  assert.match(s, /will NOT be enforced/)
})

test('the IP Proxy script only ever deletes its own abuse DROPs (to put them back on top), and forwards exactly this host\'s ports', () => {
  const s = scripts.oracleScript({ host: { name: 'S1', hostId: 'h-1', wgPublicKey: ORACLE_PUB, tunnelIp: '10.200.0.10', portStart: 33001, portEnd: 34000 }, oracle: { wgInterface: 'wg0', tunnelPrefix: '10.200.0.' } })
  execFileSync('bash', ['-n'], { input: s })
  assert.ok(!/iptables -F|--flush| -X /.test(s))
  for (const line of s.split('\n').filter(l => / -D /.test(l))) assert.match(line, /--dport \$p -j DROP/)
  assert.match(s, /--dport 33001:34000 -j DNAT --to-destination 10\.200\.0\.10/)
  assert.match(s, /POSTROUTING -o wg0 -d 10\.200\.0\.10 -p tcp --dport 33001:34000 -j MASQUERADE/) // matches the host firewall
  assert.match(s, /\/etc\/serverkit-proxy\.d\/h-1\.sh/)
  assert.match(s, /systemctl enable serverkit-proxy-rules\.service/) // survives a reboot
  // The DROPs are re-inserted after every host file has added its ACCEPTs.
  assert.ok(s.indexOf('for f in /etc/serverkit-proxy.d') < s.indexOf('iptables -I FORWARD -s 10.200.0.0/24 -p tcp --dport $p -j DROP'))
  assert.match(s, /security list/)
})

// ── the Setup Hosting job ────────────────────────────────────────────
// A pretend machine: scripts are answered by the marker they contain.
function pretend ({ failAt = null, handshake = true, health: healthFacts = GOOD } = {}) {
  return {
    spawn: (cmd, args, stdin) => {
      const body = String(stdin || '')
      if (failAt && body.includes(failAt)) return { stderr: `step ${failAt} failed`, code: 1 }
      if (body.includes('step wg-key')) return { stdout: `== wg-key\nWGPUB=${'B'.repeat(43)}=\n`, code: 0 }
      if (body.includes('echo "now=')) return { stdout: asText({ ...healthFacts, wg_handshake_age: handshake ? '5' : '' }), code: 0 }
      if (/'save'|'load'/.test(args.join(' '))) return { code: 0 }
      return { stdout: '== ok\n', code: 0 }
    },
    exec: () => ({ stdout: 'ops\n' })
  }
}

async function runJob (host, opts) {
  install(pretend(opts))
  const job = setup.newJob(host.hostId)
  job.settleMs = 0
  setup._jobs.set(host.hostId, job)
  await setup.run(job, host.hostId)
  return job
}

test('setup refuses to start before the host key is trusted or before IP Proxy settings exist', async () => {
  const h = newHost({ trusted: false })
  const j1 = await runJob(h, {})
  assert.equal(j1.state, 'failed'); assert.match(j1.error, /Trust the host key/)
  const h2 = newHost2()
  settings.oracle.wgPublicKey = ''
  const j2 = await runJob(h2, {})
  assert.match(j2.error, /IP Proxy settings/)
})
function newHost2 () {
  const h = hostsStore.add({ name: 'S2', address: '203.0.113.61', sshUser: 'ops', sshKeyPath: KEY, maxHosts: 5 })
  return hostsStore.patchInternal(h.hostId, { trusted: true, state: 'trusted' })
}

test('a clean run walks every step in order and ends with the host READY (but not yet enabled)', async () => {
  const h = newHost()
  const job = await runJob(h, {})
  assert.equal(job.state, 'ok', job.error)
  assert.deepEqual(job.steps.map(s => s.name), [
    'Check the connection', 'Install software and prepare the machine', 'Copy the lab image', 'Create the tunnel key',
    'Register the host on IP Proxy', 'Connect the tunnel and set the firewall', 'Block abuse ports for lab traffic', 'Check everything'
  ])
  assert.ok(job.steps.every(s => s.state === 'ok'))
  const stored = hostsStore.get(h.hostId)
  assert.equal(stored.state, 'ready'); assert.equal(stored.enabled, false)
  assert.equal(stored.wgPublicKey, 'B'.repeat(43) + '=')
})

test('the IP Proxy step is NOT run automatically: the commands are handed back for review', async () => {
  const h = newHost()
  const calls = install(pretend({}))
  const job = setup.newJob(h.hostId); job.settleMs = 0; setup._jobs.set(h.hostId, job)
  await setup.run(job, h.hostId)
  assert.match(job.oracleCommands, /--to-destination 10\.200\.0\./)
  assert.ok(!calls.some(c => /oracle/i.test(c.args.join(' '))), 'nothing was sent to IP Proxy')
  assert.ok(job.log.some(l => /Not run automatically/.test(l)))
})

test('no handshake yet (IP Proxy commands not run) -> awaiting_oracle, not failed; a later clean check completes it', async () => {
  const h = newHost()
  const job = await runJob(h, { handshake: false })
  assert.equal(job.state, 'needs_oracle')
  assert.equal(hostsStore.get(h.hostId).state, 'awaiting_oracle')
  install(pretend({ handshake: true }))
  const r = await health.checkHost(hostsStore.get(h.hostId))
  assert.notEqual(r.status, 'red')
})

test('a failing step stops the run, marks the step and the host, and says why', async () => {
  const h = newHost()
  const job = await runJob(h, { failAt: 'step packages' })
  assert.equal(job.state, 'failed')
  const failed = job.steps.find(s => s.state === 'failed')
  assert.equal(failed.name, 'Install software and prepare the machine')
  assert.equal(job.steps.length, 2, 'later steps did not run')
  assert.equal(hostsStore.get(h.hostId).state, 'setup_failed')
  assert.ok(job.log.some(l => /FAILED/.test(l)))
})

test('a real fault found by the final check (not just the handshake) fails the setup', async () => {
  const h = newHost()
  const job = await runJob(h, { health: { ...GOOD, image: 'missing' } })
  assert.equal(job.state, 'failed'); assert.match(job.error, /Lab image present/)
  assert.equal(hostsStore.get(h.hostId).state, 'setup_failed')
})

test('only one setup per host at a time', () => {
  const h = newHost()
  install(pretend({}))
  const first = setup.startSetup(h.hostId)
  assert.equal(first.state, 'running')
  assert.throws(() => setup.startSetup(h.hostId), /already running/)
})

test('trust flow: fetching shows a fingerprint, confirming with the SAME fingerprint pins the key, a different one is refused', async () => {
  const h = hostsStore.add({ name: 'S9', address: '203.0.113.70', sshUser: 'ops', sshKeyPath: KEY, maxHosts: 2 })
  install({
    exec: (cmd) => (cmd === 'ssh-keyscan' ? { stdout: '203.0.113.70 ssh-ed25519 AAAAC3Nza\n' } : { stdout: '' }),
    spawn: (cmd) => (cmd === 'ssh-keygen' ? { stdout: '256 SHA256:abcDEF123 203.0.113.70 (ED25519)\n', code: 0 } : { code: 0 })
  })
  const { fingerprint } = await setup.proposeTrust(h.hostId)
  assert.equal(fingerprint, 'SHA256:abcDEF123')
  assert.throws(() => setup.confirmTrust(h.hostId, 'SHA256:somethingElse'), /does not match/)
  assert.equal(hostsStore.get(h.hostId).trusted, false)
  const trusted = setup.confirmTrust(h.hostId, 'SHA256:abcDEF123')
  assert.equal(trusted.trusted, true)
  assert.match(fs.readFileSync(h.knownHostsFile, 'utf8'), /ssh-ed25519 AAAAC3Nza/)
  if (process.platform !== 'win32') assert.equal(fs.statSync(h.knownHostsFile).mode & 0o077, 0)
})

test('trust cannot be confirmed without fetching first', () => {
  const h = hostsStore.add({ name: 'S8', address: '203.0.113.71', sshUser: 'ops', sshKeyPath: KEY, maxHosts: 2 })
  assert.throws(() => setup.confirmTrust(h.hostId, 'SHA256:x'), /Fetch the host key first/)
})

test('autoConfigure ON: the IP Proxy script is sent over ssh to ORACLE (not the slave) before the slave network step', async () => {
  const h = newHost()
  Object.assign(settings.oracle, { autoConfigure: true, address: '198.51.100.9', sshUser: 'ubuntu', sshKeyPath: KEY, knownHostsFile: path.join(KEY_DIR, 'oracle_known') })
  const calls = install(pretend({}))
  const job = setup.newJob(h.hostId); job.settleMs = 0; setup._jobs.set(h.hostId, job)
  await setup.run(job, h.hostId)
  assert.equal(job.state, 'ok', job.error)
  const toOracle = calls.filter(c => c.cmd === 'ssh' && c.args.includes('ubuntu@198.51.100.9'))
  assert.equal(toOracle.length, 1)
  assert.match(String(toOracle[0].stdin || ''), /--to-destination 10\.200\.0\./)
  assert.ok(!job.log.some(l => /Not run automatically/.test(l)))
})

test('autoConfigure ON but IP Proxy ssh not set up: fails clearly instead of silently skipping', async () => {
  const h = newHost()
  settings.oracle.autoConfigure = true
  const job = await runJob(h, {})
  assert.equal(job.state, 'failed'); assert.match(job.error, /IP Proxy SSH access/)
})
