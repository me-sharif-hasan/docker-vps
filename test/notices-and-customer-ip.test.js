'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Fastify = require('fastify')

process.env.JWT_SECRET = 'test-secret'
process.env.ADMIN_KEY = 'legacy-admin-key'
const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {} }

const { settings } = require('../settings')
const persistedStore = require('../lib/persisted-lab-store')
const domains = require('../lib/platform/domains')
const notifications = require('../lib/platform/notifications')
const customerIp = require('../lib/platform/customer-ip')
const adminRoutes = require('../routes/admin-platform-routes')
const publicRoutes = require('../routes/public-platform-routes')
const appRoutes = require('../routes/app-server-routes')

const KEY = { 'x-admin-key': 'legacy-admin-key' }
const SRV = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const DAY = 24 * 60 * 60 * 1000

async function build () {
  const app = Fastify()
  await app.register(adminRoutes)
  await app.register(publicRoutes)
  await app.register(appRoutes)
  return app
}

test.beforeEach(() => {
  process.env.ADMIN_KEY = 'legacy-admin-key'
  notifications._reset(); domains._reset()
  for (const a of notifications.allAnnouncements()) notifications.removeAnnouncement(a.id)
  Object.assign(settings, { customerIp: '', customerIpPrevious: [], publicIp: '192.0.2.1' })
})
test.afterEach(() => { persistedStore.remove('dev-n') })

test('customer ip: the old address stays accepted until its grace ends', () => {
  const s = { publicIp: '192.0.2.1', customerIp: '', customerIpPrevious: [] }
  const moved = customerIp.change(s, '198.51.100.7', 10, 1000)

  assert.deepEqual(moved, { from: '192.0.2.1', to: '198.51.100.7', until: 1000 + 10 * DAY })
  assert.equal(customerIp.current(s), '198.51.100.7')
  assert.equal(customerIp.previous(s, 1000).length, 1)
  assert.equal(customerIp.previous(s, 1000 + 11 * DAY).length, 0)

  customerIp.setGrace(s, '192.0.2.1', 0, 1000)
  assert.equal(customerIp.previous(s, 1000).length, 0)
  assert.throws(() => customerIp.change(s, 'not-an-ip', 1), /IPv4/)
  assert.throws(() => customerIp.change(s, '198.51.100.7', 1), /already/)
  assert.throws(() => customerIp.change(s, '198.51.100.8', -1), /Grace/)
})

test('dns check: an old address still counts during grace and says to update', async () => {
  const s = { ...settings, sitesDomain: 'sites.example', publicIp: '192.0.2.1', customerIp: '', customerIpPrevious: [] }
  const d = domains.add(SRV, 'acct', { hostname: 'shop.com' }, s)
  const resolver = { resolveCname: async () => [domains.cnameTargetFor(SRV, s.sitesDomain)], resolve4: async () => ['192.0.2.1'] }
  customerIp.change(s, '198.51.100.7', 5)

  assert.equal(domains.recordsFor(d, s).items[0].value, '198.51.100.7')
  const during = await domains.check(d, s, resolver)
  assert.equal(during.result.root, 'ok')
  assert.match(during.result.detail.join(' '), /198\.51\.100\.7 before/)

  const after = await domains.check(d, s, resolver, Date.now() + 6 * DAY)
  assert.equal(after.result.root, 'wrong')
})

test('admin changes the address, sets grace, and tells domain owners only', async () => {
  const app = await build()
  const res = await app.inject({ method: 'POST', url: '/api/admin/ops/customer-ip', headers: KEY, payload: { ip: '198.51.100.7', graceDays: 14, notify: true } })
  assert.equal(res.statusCode, 200)

  const ops = (await app.inject({ method: 'GET', url: '/api/admin/ops', headers: KEY })).json().data
  assert.equal(ops.customerIp.current, '198.51.100.7')
  assert.equal(ops.customerIp.previous[0].ip, '192.0.2.1')
  assert.equal(notifications.noticesFor({ hasDomains: true }).length, 1)
  assert.equal(notifications.noticesFor({ subscriber: true }).length, 0)
  const status = (await app.inject({ method: 'GET', url: '/api/public/status' })).json().data
  assert.equal(status.announcements.length, 0)

  const end = await app.inject({ method: 'POST', url: '/api/admin/ops/customer-ip/grace', headers: KEY, payload: { ip: '192.0.2.1', graceDays: 0 } })
  assert.deepEqual(end.json().data.previous, [])
  const bad = await app.inject({ method: 'POST', url: '/api/admin/ops/customer-ip', headers: KEY, payload: { ip: 'x' } })
  assert.equal(bad.statusCode, 400)
  const anonymous = await app.inject({ method: 'POST', url: '/api/admin/ops/customer-ip', payload: { ip: '198.51.100.9' } })
  assert.notEqual(anonymous.statusCode, 200)
})

test('the app gets the notices meant for its device', async () => {
  const app = await build()
  notifications.announce({ title: 'Everyone', body: 'Hello', level: 'urgent' }, 'admin')
  notifications.announce({ title: 'Owners', body: 'Hello', audience: 'subscribers' }, 'admin')
  notifications.announce({ title: 'Gone', body: 'Hello', expiresAt: Date.now() - 1 }, 'admin')
  const titles = async () => (await app.inject({ method: 'POST', url: '/labs/notices', payload: { deviceId: 'dev-n' } })).json().data.items.map(n => n.title).sort()

  assert.deepEqual(await titles(), ['Everyone'])
  persistedStore.set('dev-n', { uuid: SRV, state: 'running' })
  assert.deepEqual(await titles(), ['Everyone', 'Owners'])
  assert.throws(() => notifications.announce({ title: 'a', body: 'b', audience: 'nobody' }, 'admin'), /audience/)
  assert.throws(() => notifications.announce({ title: 'a', body: 'b', days: 0 }, 'admin'), /days/)
})
