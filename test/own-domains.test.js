'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')

const subs = require('../lib/platform/subdomains')
const domains = require('../lib/platform/domains')
const dnsProof = require('../lib/platform/dns-proof')
const persistedStore = require('../lib/persisted-lab-store')
const notifications = require('../lib/platform/notifications')
const accounts = require('../lib/platform/accounts')
const sweeps = require('../lib/platform/sweeps')
const router = require('../lib/sni-router')
const edge = require('../lib/edge-proxy')
const { settings } = require('../settings')

const PLAN = { maxSubdomains: 3 }
const S = { sitesDomain: 'sites.example', publicIp: '192.0.2.1', customerIp: '', customerIpPrevious: [], domainRoutingEnabled: true, blockedDomains: [], maxDomainsPerServer: 2 }
const fail = (code) => async () => { throw Object.assign(new Error(code), { code }) }

// A tiny DNS: { cname: {name|'*.base': value}, a: {name: [ip]}, aaaa: {}, caa: {} }
function dns ({ cname = {}, a = {}, aaaa = {}, caa = {} } = {}) {
  const get = (zone, name) => zone[name] ?? zone[`*.${name.split('.').slice(1).join('.')}`]
  const or = (value) => { if (value === undefined) throw Object.assign(new Error('none'), { code: 'ENODATA' }); return value }
  return {
    resolveCname: async (n) => [or(get(cname, n))],
    resolve4: async (n) => or(get(a, n)),
    resolve6: async (n) => or(get(aaaa, n)),
    resolveCaa: async (n) => or(caa[n])
  }
}

function server (state = 'running') {
  const uuid = crypto.randomUUID()
  persistedStore.set(`dev-${uuid}`, { deviceId: `dev-${uuid}`, uuid, state, sshPort: 32100, createdAt: Date.now() })
  return uuid
}
const target = (uuid) => domains.cnameTargetFor(uuid, S.sitesDomain)
const listed = (uuid, hostname = 'shop.com') => domains.add(uuid, 'acc', { hostname }, S)
const addOwn = (uuid, body, resolver) => subs.addOwn(uuid, { domain: 'shop.com', port: 3000, ...body }, { plan: PLAN, settings: S, resolver })

test.beforeEach(() => { subs._reset(); domains._reset(); for (const d of domains.listAll()) domains.remove(d.uuid, d.domainId); for (const s of subs.all()) subs.remove(s.uuid, s.name) })

test('a name under your domain is accepted only when it points at your server', async () => {
  const a = server(); listed(a)
  await assert.rejects(() => addOwn(a, { name: 'app' }, dns()), /no CNAME record yet/)
  await assert.rejects(() => addOwn(a, { name: 'app' }, dns({ cname: { 'app.shop.com': 'other.example' } })), /points to other\.example/)
  await assert.rejects(() => addOwn(a, { name: 'app' }, dns({ a: { 'app.shop.com': ['104.16.1.1'] } })), /Cloudflare/)

  const added = await addOwn(a, { name: 'app' }, dns({ cname: { '*.shop.com': target(a) } }))

  assert.equal(added.name, 'app.shop.com')
  assert.equal(subs.lookupHost('APP.shop.com').port, 3000)
  assert.equal(subs.lookupHost('other.shop.com'), null)
})

test('the root needs a proof record under it and an A record to us', async () => {
  const a = server(); listed(a)
  await assert.rejects(() => addOwn(a, { name: '' }, dns({ a: { 'shop.com': ['192.0.2.1'] } })), /proves shop\.com is yours/)
  const proof = { '*.shop.com': target(a) }
  await assert.rejects(() => addOwn(a, { name: '@' }, dns({ cname: proof, a: { 'shop.com': ['192.0.2.9'] } })), /points to 192\.0\.2\.9/)

  const added = await addOwn(a, { name: '' }, dns({ cname: proof, a: { 'shop.com': ['192.0.2.1'] } }))

  assert.equal(added.name, 'shop.com')
})

test('AAAA and CAA records that would break it are named', async () => {
  const a = server(); listed(a)
  const cname = { '*.shop.com': target(a) }
  await assert.rejects(() => addOwn(a, { name: 'app' }, dns({ cname, aaaa: { 'app.shop.com': ['::1'] } })), /AAAA/)
  await assert.rejects(() => addOwn(a, { name: 'app' }, dns({ cname, caa: { 'shop.com': [{ issue: 'digicert.com' }] } })), /CAA/)
  await addOwn(a, { name: 'app' }, dns({ cname, caa: { 'shop.com': [{ issue: 'letsencrypt.org' }] } }))
})

test('nobody can take a name they do not control, and the new owner of the DNS replaces the old', async () => {
  const owner = server(); const other = server(); listed(owner); listed(other)
  const pointsAtOwner = dns({ cname: { '*.shop.com': target(owner) } })
  await assert.rejects(() => addOwn(other, { name: 'app' }, pointsAtOwner), /points to/)
  await addOwn(owner, { name: 'app' }, pointsAtOwner)

  await addOwn(other, { name: 'app' }, dns({ cname: { '*.shop.com': target(other) } }))

  assert.equal(subs.lookupHost('app.shop.com').uuid, other)
  assert.equal(subs.list(owner).length, 0)
})

test('platform and own-domain addresses share one limit; switched off refuses own ones', async () => {
  const a = server(); listed(a)
  const ok = dns({ cname: { '*.shop.com': target(a) } })
  subs.add(a, { name: 'on-platform', port: 80 }, { plan: PLAN })
  await addOwn(a, { name: 'one' }, ok)
  await addOwn(a, { name: 'two' }, ok)
  await assert.rejects(() => addOwn(a, { name: 'three' }, ok), /allows 3/)
  await assert.rejects(() => subs.addOwn(a, { domain: 'shop.com', name: 'x', port: 80 }, { plan: PLAN, settings: { ...S, domainRoutingEnabled: false }, resolver: ok }), /not switched on/)
})

test('a blocked name stops being served; removing the domain removes its addresses', async () => {
  const a = server(); listed(a)
  await addOwn(a, { name: 'app' }, dns({ cname: { '*.shop.com': target(a) } }))
  settings.blockedDomains = ['shop.com']
  try { assert.equal(subs.lookupHost('app.shop.com'), null) } finally { settings.blockedDomains = [] }
  subs.removeUnder(a, 'shop.com')
  assert.equal(subs.list(a).length, 0)
})

test('the daily re-check stops an address whose DNS moved, tells the owner once, and brings it back', async () => {
  const a = server(); listed(a)
  const account = accounts.ensureForDevice(`dev-${a}`, null)
  await addOwn(a, { name: 'app' }, dns({ cname: { '*.shop.com': target(a) } }))
  const before = { ...settings }
  Object.assign(settings, S)
  try {
    await sweeps.dnsSweep({ resolver: { resolveCname: fail('ETIMEOUT'), resolve4: fail('ETIMEOUT') } })
    assert.ok(subs.lookupHost('app.shop.com'), 'no answer changes nothing')

    assert.deepEqual(await sweeps.dnsSweep({ resolver: dns() }), { checked: 1, lost: 1 })
    assert.equal(subs.lookupHost('app.shop.com'), null)
    assert.equal(notifications.list(account.accountId).filter(n => n.type === 'domain_dns').length, 1)

    await sweeps.dnsSweep({ resolver: dns({ cname: { '*.shop.com': target(a) } }) })
    assert.ok(subs.lookupHost('app.shop.com'))
  } finally { Object.assign(settings, before) }
})

test('one domain check reports each record', async () => {
  const a = server()
  const result = await dnsProof.checkDomain({ base: 'shop.com', target: target(a), settings: S, resolver: dns({ a: { 'shop.com': ['192.0.2.1'] } }) })
  assert.equal(result.root, 'ok')
  assert.equal(result.wildcard, 'missing')
  assert.equal(result.proven, false)
})

test('router: managed goes to the certificate proxy, own HTTPS goes to the lab, strangers go nowhere', () => {
  const rec = { state: 'running', sshPort: 32100 }
  const deps = {
    domain: () => 'sites.example',
    uuidFor: () => null,
    record: () => rec,
    certProxy: { host: '127.0.0.1', port: 9444 },
    custom: (h) => ({ 'm.shop.com': { uuid: 'u', port: 3000, mode: 'managed' }, 'p.shop.com': { uuid: 'u', port: 8443, mode: 'passthrough' } })[h] || null
  }
  assert.deepEqual(router.resolveTarget('m.shop.com', deps), { host: '127.0.0.1', port: 9444, proxyLine: true })
  assert.deepEqual(router.resolveTarget('p.shop.com', deps), { relay: { uuid: 'u', port: 8443 } })
  assert.equal(router.resolveTarget('stranger.com', deps), null)
})

test('edge proxy: serves a proven own-domain host from its lab port', () => {
  const deps = {
    domain: () => 'sites.example',
    lookup: () => null,
    custom: (h) => h === 'app.shop.com' ? { uuid: 'u', port: 3000, mode: 'managed' } : null,
    record: () => ({ state: 'running' })
  }
  assert.deepEqual(edge.resolve({ headers: { host: 'app.shop.com:443' } }, deps), { uuid: 'u', port: 3000 })
  assert.equal(edge.resolve({ headers: { host: 'nope.shop.com' } }, deps), null)
})

test('with no customer address set, a root check says so instead of naming null', async () => {
  const resolver = { resolveCname: async () => ['t.cname.example'], resolve4: async () => ['203.0.113.9'] }
  const r = await require('../lib/platform/dns-proof').checkHost({ host: 'shop.test', base: 'shop.test', target: 't.cname.example', settings: {}, resolver })
  assert.equal(r.ok, false)
  assert.match(r.problem, /not set up yet/)
})

test('a DNS problem carries a code and its values beside the English text', async () => {
  const proof = require('../lib/platform/dns-proof')
  const resolver = { resolveCname: async () => ['other.example'], resolve4: async () => [] }
  const r = await proof.checkHost({ host: 'app.shop.test', base: 'shop.test', target: 't.cname.example', settings: {}, resolver })
  assert.deepEqual(r.reason, { code: 'dns_wrong_target', params: { host: 'app.shop.test', found: 'other.example', expected: 't.cname.example' } })
  const whole = await proof.checkDomain({ base: 'shop.test', target: 't.cname.example', settings: { publicIp: '192.0.2.1' }, resolver })
  assert.equal(whole.reasons.length, whole.detail.length)
  assert.equal(whole.reasons[0].params.host, '*.shop.test')
})
