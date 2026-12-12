'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')

process.env.LABS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'plat-'))
const plans = require('../lib/platform/plans')
const forwards = require('../lib/platform/forwards')
const domains = require('../lib/platform/domains')
const sshKeys = require('../lib/platform/ssh-keys')
const rules = require('../lib/platform/access-rules')

const UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const UUID2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

test.beforeEach(() => {
  for (const f of fs.readdirSync(process.env.LABS_DATA_DIR)) fs.rmSync(path.join(process.env.LABS_DATA_DIR, f), { force: true })
  plans._reset(); forwards._reset(); domains._reset(); sshKeys._reset(); rules._reset()
})

// ── plans ────────────────────────────────────────────────────────────
test('plans: defaults seeded; free lab is protected; edits validated', () => {
  assert.deepEqual(plans.list().map(p => p.planId).sort(), ['app-server-1', 'free-lab'])
  assert.throws(() => plans.remove('free-lab'), /cannot be removed/)
  assert.throws(() => plans.update('app-server-1', { memoryMb: 1 }), /between/)
  assert.equal(plans.update('app-server-1', { memoryMb: 2048 }).memoryMb, 2048)
  assert.equal(plans.update('app-server-1', { bandwidthGb: null }).bandwidthGb, null)
  assert.throws(() => plans.update('nope', {}), /not found/)
})

test('plans: create validates id and rejects duplicates', () => {
  assert.throws(() => plans.create({ planId: 'Bad ID', name: 'x', memoryMb: 512, cpuCores: 1, diskGb: 5, maxPorts: 1, backupRetention: 1 }), /planId/)
  const p = plans.create({ planId: 'big', name: 'Big', memoryMb: 4096, cpuCores: 2, diskGb: 50, maxPorts: 10, backupRetention: 5 })
  assert.equal(p.kind, 'server')
  assert.throws(() => plans.create({ planId: 'big', name: 'Big', memoryMb: 4096, cpuCores: 2, diskGb: 50, maxPorts: 10, backupRetention: 5 }), /already exists/)
  assert.throws(() => plans.create({ planId: 'oops', name: 'x', memoryMb: 512, cpuCores: 1, diskGb: 5, maxPorts: 1 }), /backupRetention is required/)
})

test('plans: planFor maps a Play product to its plan, persisted to the server plan, else free', () => {
  plans.create({ planId: 'pro-2', name: 'Pro 2', memoryMb: 2048, cpuCores: 1, diskGb: 20, maxPorts: 8, backupRetention: 5, playProductId: 'pro_two' })
  assert.equal(plans.planFor({ persisted: true }, { productId: 'pro_two' }).planId, 'pro-2')
  assert.equal(plans.planFor({ persisted: true }, { productId: 'unknown' }).kind, 'server')
  assert.equal(plans.planFor({ persisted: false }, null).planId, 'free-lab')
  plans.update('pro-2', { active: false })
  assert.notEqual(plans.planFor({ persisted: true }, { productId: 'pro_two' }).planId, 'pro-2')
})

// ── forwards ─────────────────────────────────────────────────────────
const plan = { maxPorts: 2 }
const range = [40000, 40009]

test('forwards: assigned external ports are unique across servers and stay in range', () => {
  const a = forwards.add(UUID, { internalPort: 3000 }, { plan, range })
  const b = forwards.add(UUID2, { internalPort: 3000 }, { plan, range })
  assert.notEqual(a.externalPort, b.externalPort)
  assert.ok(a.externalPort >= 40000 && a.externalPort <= 40009)
  assert.equal(a.enabled, false)
})

test('forwards: plan limit, duplicates, bad and blocked ports are refused', () => {
  forwards.add(UUID, { internalPort: 3000 }, { plan, range })
  assert.throws(() => forwards.add(UUID, { internalPort: 3000 }, { plan, range }), /already forwarded/)
  forwards.add(UUID, { internalPort: 3001 }, { plan, range })
  assert.throws(() => forwards.add(UUID, { internalPort: 3002 }, { plan, range }), /allows 2/)
  assert.throws(() => forwards.add(UUID2, { internalPort: 0 }, { plan, range }), /between 1 and 65535/)
  assert.throws(() => forwards.add(UUID2, { internalPort: 70000 }, { plan, range }), /between 1 and 65535/)
  assert.throws(() => forwards.add(UUID2, { internalPort: 22 }, { plan, range }), /cannot be forwarded/)
  assert.throws(() => forwards.add(UUID2, { internalPort: 25 }, { plan, range }), /cannot be forwarded/)
  assert.throws(() => forwards.add(UUID2, { internalPort: 80 }, { plan: { maxPorts: 0 }, range }), /does not include/)
})

test('forwards: running out of external ports is a clear error', () => {
  const tiny = [50000, 50001]
  forwards.add(UUID, { internalPort: 1 }, { plan: { maxPorts: 5 }, range: tiny })
  forwards.add(UUID, { internalPort: 2 }, { plan: { maxPorts: 5 }, range: tiny })
  assert.throws(() => forwards.add(UUID, { internalPort: 3 }, { plan: { maxPorts: 5 }, range: tiny }), /No external ports/)
})

test('forwards: UDP needs an approved request; approval flow and revoke', () => {
  assert.throws(() => forwards.add(UUID, { internalPort: 9999, protocol: 'udp' }, { plan, range }), /needs approval/)
  assert.throws(() => forwards.requestUdp(UUID, 'acc', 'short'), /Describe/)
  forwards.requestUdp(UUID, 'acc', 'A game server for friends')
  assert.throws(() => forwards.requestUdp(UUID, 'acc', 'A game server for friends'), /already waiting/)
  assert.throws(() => forwards.add(UUID, { internalPort: 9999, protocol: 'udp' }, { plan, range }), /needs approval/)
  forwards.decideUdp(UUID, 'approved', 'admin1')
  const f = forwards.add(UUID, { internalPort: 9999, protocol: 'udp' }, { plan, range })
  assert.equal(f.protocol, 'udp')
  forwards.revokeUdp(UUID, 'admin1', 'abuse')
  assert.equal(forwards.list(UUID).filter(x => x.protocol === 'udp').length, 0)
  assert.equal(forwards.isUdpApproved(UUID), false)
})

test('forwards: another server cannot toggle or remove my forward; status is draft until enforced', () => {
  const f = forwards.add(UUID, { internalPort: 3000 }, { plan, range })
  assert.equal(forwards.setEnabled(UUID2, f.forwardId, true), null)
  assert.equal(forwards.remove(UUID2, f.forwardId), false)
  forwards.setEnabled(UUID, f.forwardId, true)
  assert.equal(forwards.statusOf(forwards.get(f.forwardId), false), 'draft')
  assert.equal(forwards.statusOf(forwards.get(f.forwardId), true), 'active')
  forwards.setEnabled(UUID, f.forwardId, false)
  assert.equal(forwards.statusOf(forwards.get(f.forwardId), true), 'off')
})

// ── domains ──────────────────────────────────────────────────────────
const S = { sitesDomain: 'labs-sites.example', panelDomain: 'serverkitlabs.example', blockedDomains: ['evil.test'], maxDomainsPerServer: 2, publicIp: '203.0.113.7' }

test('domains: normalisation and validation', () => {
  assert.equal(domains.normalizeHostname(' App.Example.COM. '), 'app.example.com')
  for (const bad of ['', 'nodot', '1.2.3.4', '-a.example.com', 'a..com', 'a b.com', 'x'.repeat(64) + '.com', 'host:80']) {
    assert.throws(() => domains.normalizeHostname(bad), /valid domain|IP address/, bad)
  }
})

test('domains: platform domains, blocked domains, duplicates and per-server limit are refused', () => {
  assert.throws(() => domains.add(UUID, 'a', { hostname: 'x.labs-sites.example' }, S), /belongs to the platform/)
  assert.throws(() => domains.add(UUID, 'a', { hostname: 'serverkitlabs.example' }, S), /belongs to the platform/)
  assert.throws(() => domains.add(UUID, 'a', { hostname: 'shop.evil.test' }, S), /cannot be used/)
  domains.add(UUID, 'a', { hostname: 'one.example.com' }, S)
  assert.throws(() => domains.add(UUID, 'a', { hostname: 'ONE.example.com' }, S), /already added/)
  domains.add(UUID2, 'b', { hostname: 'one.example.com' }, S) // listing a domain claims nothing
  domains.add(UUID, 'a', { hostname: 'two.example.com' }, S)
  assert.throws(() => domains.add(UUID, 'a', { hostname: 'three.example.com' }, S), /can have 2/)
})
test('domains: the CNAME target is stable, unique per server, and the records are an A and a wildcard', () => {
  const t1 = domains.cnameTargetFor(UUID, S.sitesDomain)
  assert.equal(t1, domains.cnameTargetFor(UUID, S.sitesDomain))
  assert.notEqual(t1, domains.cnameTargetFor(UUID2, S.sitesDomain))
  assert.match(t1, /^[a-z0-9]{10}\.cname\.labs-sites\.example$/)
  const d = domains.add(UUID, 'a', { hostname: 'example.org' }, S)
  assert.deepEqual(domains.recordsFor(d, S).items, [{ type: 'A', name: '@', value: '203.0.113.7' }, { type: 'CNAME', name: '*', value: t1 }])
  assert.equal(domains.recordsFor(d, { ...S, sitesDomain: '' }).configured, false)
})

function ed25519Line (comment = 'me@laptop') {
  const type = Buffer.from('ssh-ed25519'); const key = crypto.randomBytes(32)
  const blob = Buffer.concat([u32(type.length), type, u32(key.length), key])
  return `ssh-ed25519 ${blob.toString('base64')} ${comment}`
}
function u32 (n) { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
function rsaLine (bits) {
  const type = Buffer.from('ssh-rsa'); const e = Buffer.from([1, 0, 1]); const n = Buffer.concat([Buffer.from([0]), crypto.randomBytes(bits / 8)])
  const blob = Buffer.concat([u32(type.length), type, u32(e.length), e, u32(n.length), n])
  return `ssh-rsa ${blob.toString('base64')} rsa`
}

test('ssh keys: valid ed25519 and 2048-bit rsa accepted; comment is dropped from the stored line', () => {
  const k = sshKeys.add('acc', { publicKey: ed25519Line('evil comment') })
  assert.ok(!k.publicKey.includes('evil'))
  assert.match(k.fingerprint, /^SHA256:/)
  assert.doesNotThrow(() => sshKeys.parsePublicKey(rsaLine(2048)))
})

test('ssh keys: weak rsa, options injection, multi-line, wrong type, garbage are all refused', () => {
  assert.throws(() => sshKeys.parsePublicKey(rsaLine(1024)), /at least 2048/)
  const good = ed25519Line()
  assert.throws(() => sshKeys.parsePublicKey(`command="rm -rf /" ${good}`), /Unsupported key type/)
  assert.throws(() => sshKeys.parsePublicKey(`${good}\n${good}`), /single public key/)
  assert.throws(() => sshKeys.parsePublicKey('ssh-dss AAAA'), /Unsupported/)
  assert.throws(() => sshKeys.parsePublicKey('ssh-ed25519 !!!!'), /not valid/)
  assert.throws(() => sshKeys.parsePublicKey('ssh-ed25519 AAAA'), /not valid/)
  assert.throws(() => sshKeys.parsePublicKey(''), /single public key/)
  const mismatched = good.replace('ssh-ed25519', 'ecdsa-sha2-nistp256')
  assert.throws(() => sshKeys.parsePublicKey(mismatched), /not valid/)
})

test('ssh keys: duplicates, per-account limit, ownership on remove, scoping', () => {
  const line = ed25519Line()
  sshKeys.add('acc', { publicKey: line })
  assert.throws(() => sshKeys.add('acc', { publicKey: line }), /already added/)
  const scoped = sshKeys.add('acc', { publicKey: line, uuid: UUID })
  assert.equal(sshKeys.remove('other', scoped.keyId), null)
  assert.equal(sshKeys.forServer('acc', UUID).length, 2)
  assert.equal(sshKeys.forServer('acc', UUID2).length, 1)
  for (let i = 0; i < 18; i++) sshKeys.add('acc', { publicKey: ed25519Line() })
  assert.throws(() => sshKeys.add('acc', { publicKey: ed25519Line() }), /up to 20/)
})

test('ssh keys: authorized_keys always starts with the platform key and has only key lines', () => {
  const k = sshKeys.add('acc', { publicKey: ed25519Line() })
  const out = sshKeys.authorizedKeysContent('ssh-rsa PLATFORMKEY serverkit-lab\n', [k])
  const lines = out.trimEnd().split('\n')
  assert.equal(lines[0], 'ssh-rsa PLATFORMKEY serverkit-lab')
  assert.equal(lines.length, 2)
  assert.ok(out.endsWith('\n'))
})

// ── access rules ─────────────────────────────────────────────────────
test('access rules: accepts IPs and ranges, refuses 0.0.0.0/0, junk, duplicates', () => {
  assert.equal(rules.add(UUID, { cidr: '203.0.113.5' }).cidr, '203.0.113.5/32')
  assert.equal(rules.add(UUID, { cidr: '10.0.0.0/8' }).cidr, '10.0.0.0/8')
  assert.equal(rules.add(UUID, { cidr: '2001:db8::/32' }).cidr, '2001:db8::/32')
  assert.throws(() => rules.add(UUID, { cidr: '0.0.0.0/0' }), /everyone/)
  assert.throws(() => rules.add(UUID, { cidr: '1.2.3.4/33' }), /not valid/)
  assert.throws(() => rules.add(UUID, { cidr: 'hello' }), /IP address/)
  assert.throws(() => rules.add(UUID, { cidr: '203.0.113.5' }), /already in the list/)
})

test('access rules: other server cannot remove mine; cap enforced', () => {
  const r = rules.add(UUID, { cidr: '203.0.113.5' })
  assert.equal(rules.remove(UUID2, r.ruleId), false)
  assert.equal(rules.remove(UUID, r.ruleId), true)
  for (let i = 0; i < 20; i++) rules.add(UUID, { cidr: `198.51.100.${i + 1}` })
  assert.throws(() => rules.add(UUID, { cidr: '198.51.100.99' }), /can have 20/)
})
