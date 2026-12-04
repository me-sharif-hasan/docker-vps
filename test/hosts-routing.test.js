'use strict'

// End to end through the real podman-client, firewall, quota and lifecycle
// code, with only the machine itself pretended (fake-exec): proves which
// MACHINE every command lands on.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

process.env.JWT_SECRET = 'test-secret'
for (const m of ['../auth', '../activity', '../bandwidth-history']) {
  const p = require.resolve(m)
  const exportsByModule = {
    '../auth': {},
    '../activity': { logProvision () {}, getRecentActivity: () => [], getSuspiciousDevices: () => [], countryForIp: () => null },
    '../bandwidth-history': { logSessionBandwidth () {}, getRollingAvgRateBytesPerSec: () => null }
  }
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsByModule[m] }
}

const snapshotStore = require('../lib/snapshot-store')
snapshotStore.uploadSnapshotStream = async (uuid, stream) => { let n = 0; for await (const c of stream) n += c.length; return { key: `lab-backups/${uuid}/1.tar`, sizeBytes: n || 5 } }
snapshotStore.deleteObject = async () => {}
snapshotStore.pruneBackups = async () => []
snapshotStore.deleteSnapshot = async () => {}

const hostsStore = require('../lib/hosts/store')
const persistedStore = require('../lib/persisted-lab-store')
const { sessions, deviceSessions } = require('../lib/session-store')
const { usedPorts } = require('../lib/firewall-ports')
const { settings } = require('../settings')
const manager = require('../container-manager')
const lifecycle = require('../lib/persisted-lab-lifecycle')
const { install, uninstall } = require('./helpers/fake-exec')

const KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'routekeys-'))
const KEY = path.join(KEY_DIR, 'k')
fs.writeFileSync(KEY, 'x', { mode: 0o600 })

const UUID1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const UUID2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'

let slave
function machine () {
  return (cmd, args) => {
    const text = cmd === 'ssh' ? args.at(-1) : [cmd, ...args].join(' ')
    if (/'?run'? /.test(text) && /--name/.test(text)) return { stdout: 'container-abc\n' }
    if (/UpperDir/.test(text)) return { stdout: '/mnt/lab-storage/overlay/x/diff\n' }
    if (/State\.Running/.test(text)) return { stdout: 'true\n' }
    return { stdout: '' }
  }
}
const where = (c) => (c.cmd === 'ssh' ? c.args.at(-2) : 'local')
const textOf = (c) => (c.cmd === 'ssh' ? c.args.at(-1) : c.args.join(' '))
const hostCalls = (calls, w) => calls.filter(c => c.kind === 'exec' && where(c) === w)

test.beforeEach(() => {
  hostsStore._reset(); sessions.clear(); deviceSessions.clear(); usedPorts.clear()
  for (const r of persistedStore.all()) persistedStore.remove(r.deviceId)
  slave = hostsStore.add({ name: 'S1', address: '203.0.113.50', sshUser: 'ops', sshKeyPath: KEY, maxHosts: 5 })
  slave = hostsStore.patchInternal(slave.hostId, { trusted: true, state: 'ready', enabled: true, cpuCount: 4 })
  Object.assign(settings, { hostsEnabled: false, masterCapacity: null, persistedLabsEnabled: false, subscriberDeviceIds: [], proDeviceIds: [], applyPlanLimits: false })
})
test.afterEach(() => { uninstall(); for (const s of sessions.values()) clearTimeout(s.timer); sessions.clear() })
test.after(() => { fs.rmSync(KEY_DIR, { recursive: true, force: true }); Object.assign(settings, { hostsEnabled: false, persistedLabsEnabled: false, subscriberDeviceIds: [] }) })

test('switch OFF: a free lab is provisioned on the master with plain sudo commands and NO ssh at all', async () => {
  const calls = install({ exec: machine() })
  const r = await manager.provisionContainer(UUID1, 'dev-a', '198.51.100.1')
  assert.ok(r.sshPort >= 32000 && r.sshPort <= 33000)
  assert.equal(sessions.get(UUID1).hostId, 'local')
  assert.equal(calls.filter(c => c.cmd === 'ssh').length, 0)
  assert.ok(calls.some(c => c.cmd === 'sudo' && c.args.includes('podman') && c.args.includes('run')))
  assert.ok(calls.some(c => c.cmd === 'sudo' && c.args[0] === 'ufw' && c.args.includes(String(r.sshPort))))
  await manager.destroyContainer(UUID1)
})

test('switch ON: with the master busier, a free lab goes to the slave - every command over ssh to that machine', async () => {
  settings.hostsEnabled = true
  persistedStore.set('x1', { deviceId: 'x1', uuid: 'u-x1', hostId: 'local', state: 'running' }) // master load 1
  const calls = install({ exec: machine() })
  const r = await manager.provisionContainer(UUID1, 'dev-a', '198.51.100.1')
  const s = sessions.get(UUID1)
  assert.equal(s.hostId, slave.hostId)
  assert.ok(r.sshPort >= slave.portStart && r.sshPort <= slave.portEnd, `port ${r.sshPort} not in the slave range`)
  const onSlave = hostCalls(calls, 'ops@203.0.113.50')
  assert.ok(onSlave.some(c => /'run'/.test(textOf(c)) && /lab-aaaaaaaa/.test(textOf(c))), 'container created on the slave')
  assert.ok(onSlave.some(c => /'xfs_quota'/.test(textOf(c))), 'disk quota set on the slave')
  assert.ok(onSlave.some(c => /'ufw' 'allow'/.test(textOf(c)) && textOf(c).includes(`'${r.sshPort}'`)), 'firewall opened on the slave')
  assert.ok(calls.some(c => /dev\/tcp\/127\.0\.0\.1/.test(textOf(c))), 'readiness was probed on the slave')
  assert.equal(hostCalls(calls, 'local').length, 0, 'nothing ran on the master')

  calls.length = 0
  await manager.destroyContainer(UUID1)
  assert.ok(hostCalls(calls, 'ops@203.0.113.50').some(c => /'rm' '-f' 'container-abc'/.test(textOf(c))), 'teardown happened on the slave')
  assert.equal(hostCalls(calls, 'local').length, 0)
  assert.equal(sessions.has(UUID1), false)
})

test('the master keeps its own limit of 10 free labs; the slave is limited by its own capacity', async () => {
  settings.hostsEnabled = true
  install({ exec: machine() })
  hostsStore.patchInternal(slave.hostId, { maxHosts: 1 })
  for (let i = 0; i < 10; i++) sessions.set(`m${i}`, { uuid: `m${i}`, hostId: 'local', timer: null })
  persistedStore.set('x1', { deviceId: 'x1', uuid: 'u-x1', hostId: slave.hostId, state: 'running' }) // slave full
  await assert.rejects(manager.provisionContainer(UUID1, 'dev-a', '198.51.100.1'), /Maximum concurrent/)
})

test('a saved server is created on the least-loaded host and remembers it; later operations follow it there', async () => {
  settings.hostsEnabled = true; settings.persistedLabsEnabled = true; settings.subscriberDeviceIds = ['dev-sub']
  persistedStore.set('x1', { deviceId: 'x1', uuid: 'u-x1', hostId: 'local', state: 'running' }) // master load 1
  const calls = install({ exec: machine() })
  const r = await manager.provisionContainer(UUID2, 'dev-sub', '198.51.100.2')
  assert.equal(r.expiresAt, null)
  const rec = persistedStore.get('dev-sub')
  assert.equal(rec.hostId, slave.hostId)
  assert.ok(rec.sshPort >= slave.portStart && rec.sshPort <= slave.portEnd)
  assert.equal(hostCalls(calls, 'local').length, 0)

  calls.length = 0
  await lifecycle.restartServer(rec.uuid)
  assert.ok(hostCalls(calls, 'ops@203.0.113.50').some(c => /'restart'/.test(textOf(c))))
  assert.equal(hostCalls(calls, 'local').length, 0)

  calls.length = 0
  const stopped = await manager.destroyContainer(rec.uuid) // "end session" of a saved server = snapshot then stop
  assert.equal(stopped.stopped, true)
  const text = calls.map(textOf)
  assert.ok(calls.some(c => c.kind === 'spawn' && c.cmd === 'ssh' && /'export'/.test(c.args.at(-1))), 'the export streamed from the slave')
  assert.ok(text.some(t => /'stop'/.test(t)))
  assert.equal(calls.filter(c => c.kind === 'exec' && c.cmd !== 'ssh').length, 0, 'no stray local command')
  assert.equal(persistedStore.get('dev-sub').state, 'stopped')
})

test('a saved server on a host that was removed fails loudly and never touches the master', async () => {
  settings.persistedLabsEnabled = true; settings.subscriberDeviceIds = ['dev-sub']
  persistedStore.set('dev-sub', { deviceId: 'dev-sub', uuid: UUID2, containerId: 'c1', sshPort: 33100, projectId: 1, publicKey: 'p', privateKey: 'k', state: 'running', hostId: 'h-gone', createdAt: 1, lastSeenAt: 1 })
  const calls = install({ exec: machine() })
  await assert.rejects(manager.provisionContainer('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', 'dev-sub', '198.51.100.2'), /not available/)
  await assert.rejects(lifecycle.restartServer(UUID2), /not available/)
  assert.equal(calls.length, 0)
})

test('records written before multi-host (no hostId) still run on the master, even with the switch on', async () => {
  settings.hostsEnabled = true; settings.persistedLabsEnabled = true; settings.subscriberDeviceIds = ['dev-old']
  persistedStore.set('dev-old', { deviceId: 'dev-old', uuid: UUID2, containerId: 'c-old', sshPort: 32100, projectId: 1, publicKey: 'p', privateKey: 'k', state: 'running', createdAt: 1, lastSeenAt: 1 })
  const calls = install({ exec: machine() })
  await lifecycle.restartServer(UUID2)
  assert.ok(calls.some(c => c.cmd === 'sudo' && c.args.includes('restart')))
  assert.equal(calls.filter(c => c.cmd === 'ssh').length, 0)
})

test('a slave without disk quotas skips xfs_quota instead of failing the provision', async () => {
  settings.hostsEnabled = true
  hostsStore.patchInternal(slave.hostId, { quota: false })
  persistedStore.set('x1', { deviceId: 'x1', uuid: 'u-x1', hostId: 'local', state: 'running' })
  const calls = install({ exec: machine() })
  await manager.provisionContainer(UUID1, 'dev-a', '198.51.100.1')
  assert.equal(sessions.get(UUID1).hostId, slave.hostId)
  assert.ok(!calls.some(c => /'xfs_quota'/.test(textOf(c))))
  await manager.destroyContainer(UUID1)
})

test('a slave that is missing the lab image says so instead of trying to build it', async () => {
  settings.hostsEnabled = true
  persistedStore.set('x1', { deviceId: 'x1', uuid: 'u-x1', hostId: 'local', state: 'running' })
  install({ exec: (cmd, args) => { if (/image' 'inspect/.test(cmd === 'ssh' ? args.at(-1) : '')) throw new Error('no such image'); return machine()(cmd, args) } })
  await assert.rejects(manager.provisionContainer(UUID1, 'dev-a', '198.51.100.1'), /does not have the lab image/)
  assert.equal(sessions.has(UUID1), false)
})

test('an unknown stray container is searched for on every host before giving up', async () => {
  const calls = install({ exec: (cmd, args) => { const t = cmd === 'ssh' ? args.at(-1) : args.join(' '); if (/inspect/.test(t) && cmd !== 'ssh') throw new Error('no such container'); return machine()(cmd, args) } })
  const r = await manager.destroyContainer(UUID1) // not in sessions: orphan path
  assert.equal(r.reason, 'orphaned')
  assert.ok(calls.some(c => c.cmd === 'sudo'), 'master tried first')
  assert.ok(calls.some(c => c.cmd === 'ssh'), 'then the slave')
})

// ── proxy modes: which lab leaves from where ─────────────────────────────────
const bound = (calls) => calls.map(textOf).find(t => /'run'/.test(t) && /--name/.test(t)) || ''

test('mode "free": a new free lab on a slave is started bound to the tunnel address; "all" and "open" add nothing', async () => {
  settings.hostsEnabled = true
  persistedStore.set('x1', { deviceId: 'x1', uuid: 'u-x1', hostId: 'local', state: 'running' })
  for (const [mode, expected] of [['free', true], ['all', false], ['open', false]]) {
    settings.proxyMode = mode
    sessions.clear(); usedPorts.clear()
    const calls = install({ exec: machine() })
    await manager.provisionContainer(UUID1, 'dev-a', '198.51.100.1')
    const run = bound(calls)
    assert.equal(/'--network' 'pasta:-o,10\.200\.0\.\d+'/.test(run), expected, `${mode}: ${run}`)
    if (expected) assert.ok(run.includes(`pasta:-o,${slave.tunnelIp}`))
    await manager.destroyContainer(UUID1)
    uninstall()
  }
  settings.proxyMode = 'all'
})

test('mode "free": a saved (paid) server is never bound, and a lab on the master never is', async () => {
  settings.hostsEnabled = true; settings.persistedLabsEnabled = true; settings.subscriberDeviceIds = ['dev-sub']; settings.proxyMode = 'free'
  persistedStore.set('x1', { deviceId: 'x1', uuid: 'u-x1', hostId: 'local', state: 'running' })
  const calls = install({ exec: machine() })
  await manager.provisionContainer(UUID2, 'dev-sub', '198.51.100.2')
  assert.equal(persistedStore.get('dev-sub').hostId, slave.hostId)
  assert.ok(!/pasta/.test(bound(calls)), 'saved server must leave directly in free mode')
  uninstall(); sessions.clear(); persistedStore.remove('dev-sub'); persistedStore.remove('x1')
  settings.hostsEnabled = false; settings.persistedLabsEnabled = false; settings.subscriberDeviceIds = []
  const calls2 = install({ exec: machine() })
  await manager.provisionContainer('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9', 'dev-m', '198.51.100.3')
  assert.ok(!/pasta/.test(bound(calls2)), 'master labs are never bound')
  await manager.destroyContainer('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9')
  settings.proxyMode = 'all'
})

test('the address handed to the user: master = HOST_IP as before, extra host = the IP Proxy address', async () => {
  const placement = require('../lib/hosts/placement')
  const prev = { host: process.env.HOST_IP, ip: settings.oracle.publicIp }
  process.env.HOST_IP = '198.51.100.7'
  try {
    settings.oracle.publicIp = ''
    assert.equal(placement.publicIpFor('local'), '198.51.100.7')
    assert.equal(placement.publicIpFor(undefined), '198.51.100.7')
    assert.equal(placement.publicIpFor(slave.hostId), '198.51.100.7', 'no proxy address set: falls back to HOST_IP')
    settings.oracle.publicIp = '203.0.113.99'
    assert.equal(placement.publicIpFor(slave.hostId), '203.0.113.99')
    assert.equal(placement.publicIpFor('local'), '198.51.100.7', 'the master never changes')
    sessions.set('s-1', { uuid: 's-1', hostId: slave.hostId })
    assert.equal(placement.publicIpForUuid('s-1'), '203.0.113.99')
  } finally {
    sessions.delete('s-1')
    if (prev.host === undefined) delete process.env.HOST_IP; else process.env.HOST_IP = prev.host
    settings.oracle.publicIp = prev.ip
  }
})

test('an outbound bind address that is not an IPv4 address is refused before anything runs', async () => {
  const podmanClient = require('../lib/podman-client')
  const calls = install({ exec: machine() })
  await assert.rejects(podmanClient.createContainer(UUID1, 'ssh-ed25519 AAAA', 32001, undefined, undefined, { outboundVia: '1.2.3.4; reboot' }), /Invalid outbound address/)
  assert.equal(calls.length, 0)
})
