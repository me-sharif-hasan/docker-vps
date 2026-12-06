'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Fastify = require('fastify')

process.env.JWT_SECRET = 'test-secret'
process.env.GITHUB_OAUTH_CLIENT_ID = 'Ov23testclient'
process.env.GITHUB_OAUTH_CLIENT_SECRET = 'test-client-secret'
process.env.ADMIN_GITHUB_IDS = '55604433,777:support,not-a-number,888:bogus'
process.env.PUBLIC_BASE_URL = 'https://labs.example.test'
const authPath = require.resolve('../auth')
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {} }

const github = require('../lib/platform/github-sso')
const admins = require('../lib/platform/admins')
const routes = require('../routes/admin-platform-routes')

test.beforeEach(() => admins._reset())

const ghFetch = (user, { tokenOk = true, userOk = true } = {}) => async (url) => {
  if (url.includes('access_token')) return { ok: tokenOk, json: async () => (tokenOk ? { access_token: 'gho_x' } : { error: 'bad_verification_code' }) }
  return { ok: userOk, json: async () => user }
}

function start () {
  const { url, nonce } = github.begin()
  const state = new URL(url).searchParams.get('state')
  return { url, nonce, state, cookieHeader: `${github.COOKIE}=${nonce}` }
}

test('allowlist keeps valid ids and roles and drops junk', () => {
  const list = github.allowlist()
  assert.equal(list.get('55604433'), 'owner')
  assert.equal(list.get('777'), 'support')
  assert.equal(list.size, 2)
})

test('authorize url carries client id, callback, signed state and no signup', () => {
  const { url } = github.begin()
  const u = new URL(url)
  assert.equal(u.origin + u.pathname, 'https://github.com/login/oauth/authorize')
  assert.equal(u.searchParams.get('client_id'), 'Ov23testclient')
  assert.equal(u.searchParams.get('redirect_uri'), 'https://labs.example.test/api/admin/auth/github/callback')
  assert.ok(u.searchParams.get('state').split('.').length === 3)
})

test('an allowed id completes sign-in with its allowlisted role', async () => {
  const s = start()
  const who = await github.complete({ code: 'abc', state: s.state, cookieHeader: s.cookieHeader }, ghFetch({ id: 777, login: 'Helper' }))
  assert.deepEqual(who, { githubId: '777', login: 'Helper', role: 'support' })
})

test('an id that is not on the list is refused even with a valid code', async () => {
  const s = start()
  await assert.rejects(github.complete({ code: 'abc', state: s.state, cookieHeader: s.cookieHeader }, ghFetch({ id: 1, login: 'stranger' })), /not allowed/)
})

test('a login name that matches but a different id is refused (ids, not names)', async () => {
  const s = start()
  await assert.rejects(github.complete({ code: 'abc', state: s.state, cookieHeader: s.cookieHeader }, ghFetch({ id: 999999, login: 'me-sharif-hasan' })), /not allowed/)
})

test('login CSRF: state from another browser (no matching cookie) is refused', async () => {
  const s = start()
  await assert.rejects(github.complete({ code: 'abc', state: s.state, cookieHeader: '' }, ghFetch({ id: 55604433, login: 'me' })), /did not start in this browser/)
  await assert.rejects(github.complete({ code: 'abc', state: s.state, cookieHeader: `${github.COOKIE}=deadbeef` }, ghFetch({ id: 55604433, login: 'me' })), /did not start in this browser/)
})

test('forged or garbage state is refused', async () => {
  await assert.rejects(github.complete({ code: 'abc', state: 'x.y.z', cookieHeader: `${github.COOKIE}=1` }, ghFetch({ id: 55604433, login: 'me' })), /expired|Start again/)
})

test('GitHub rejecting the code is refused', async () => {
  const s = start()
  await assert.rejects(github.complete({ code: 'abc', state: s.state, cookieHeader: s.cookieHeader }, ghFetch({}, { tokenOk: false })), /refused the code/)
})

test('githubLogin creates a passwordless admin keyed by id, and reuses it', () => {
  const a = admins.githubLogin({ githubId: '55604433', login: 'Me-Sharif', role: 'owner' })
  assert.equal(a.admin.username, 'gh-me-sharif')
  assert.equal(a.admin.role, 'owner')
  assert.equal(admins.verifyToken(a.token).adminId, a.admin.adminId)
  const again = admins.githubLogin({ githubId: '55604433', login: 'renamed-person', role: 'owner' })
  assert.equal(again.admin.adminId, a.admin.adminId, 'same id is the same admin even after a rename')
  assert.equal(admins.count(), 1)
  assert.throws(() => admins.login('gh-me-sharif', '', undefined), /Wrong username/)
})

test('a role change in the allowlist signs out older sessions', () => {
  const first = admins.githubLogin({ githubId: '777', login: 'helper', role: 'owner' })
  admins.githubLogin({ githubId: '777', login: 'helper', role: 'support' })
  assert.throws(() => admins.verifyToken(first.token), /no longer valid/)
})

test('a disabled GitHub admin cannot sign in', () => {
  const a = admins.githubLogin({ githubId: '777', login: 'helper', role: 'support' })
  admins.update(a.admin.adminId, { disabled: true })
  assert.throws(() => admins.githubLogin({ githubId: '777', login: 'helper', role: 'support' }), /disabled/)
})

test('routes: start sets a nonce cookie and redirects to GitHub; bad callback goes back to the panel with an error', async () => {
  const app = Fastify()
  await app.register(routes)
  const cfg = await app.inject('/api/admin/auth/github/config')
  assert.equal(cfg.json().data.enabled, true)

  const st = await app.inject('/api/admin/auth/github/start')
  assert.equal(st.statusCode, 302)
  assert.ok(st.headers.location.startsWith('https://github.com/login/oauth/authorize?'))
  const cookie = String(st.headers['set-cookie'])
  assert.match(cookie, /sk_gh_nonce=[0-9a-f]{32}/)
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /Secure/)
  assert.match(cookie, /SameSite=Lax/)

  const cb = await app.inject('/api/admin/auth/github/callback?code=abc&state=forged')
  assert.equal(cb.statusCode, 302)
  assert.match(cb.headers.location, /^\/dashboard\/#sso_error=/)
  assert.ok(!cb.headers.location.includes('sso='), 'no token on failure')

  const cancelled = await app.inject('/api/admin/auth/github/callback?error=access_denied')
  assert.match(cancelled.headers.location, /sso_error=/)
  await app.close()
})

test('routes: sign-in is off (404) when GitHub is not configured', async () => {
  const saved = process.env.GITHUB_OAUTH_CLIENT_SECRET
  delete process.env.GITHUB_OAUTH_CLIENT_SECRET
  const app = Fastify()
  await app.register(routes)
  assert.equal((await app.inject('/api/admin/auth/github/config')).json().data.enabled, false)
  assert.equal((await app.inject('/api/admin/auth/github/start')).statusCode, 404)
  assert.equal((await app.inject('/api/admin/auth/github/callback?code=a&state=b')).statusCode, 404)
  process.env.GITHUB_OAUTH_CLIENT_SECRET = saved
  await app.close()
})
