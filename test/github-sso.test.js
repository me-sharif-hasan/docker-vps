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

const fs = require('node:fs')
const path = require('node:path')
// the admins store lives on disk, so wipe it too or one test's admins leak into the next
test.beforeEach(() => { fs.rmSync(path.join(process.env.LABS_DATA_DIR, 'admins.json'), { force: true }); admins._reset() })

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

  const hop = await app.inject('/api/admin/auth/github/start')
  assert.equal(hop.statusCode, 302)
  assert.equal(hop.headers.location, 'https://labs.example.test/api/admin/auth/github/start', 'a non-canonical host hops to the canonical one first')
  assert.ok(!hop.headers['set-cookie'])

  const st = await app.inject({ url: '/api/admin/auth/github/start', headers: { host: 'labs.example.test' } })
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

// ── admins added from the panel ──────────────────────────────────────────
const ghLookup = (status, body) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => body })

test('lookupUser resolves a username to the permanent id and rejects junk, orgs and unknown names', async () => {
  assert.deepEqual(await github.lookupUser('@Octocat', ghLookup(200, { id: 583231, login: 'octocat', type: 'User' })), { githubId: '583231', login: 'octocat' })
  await assert.rejects(github.lookupUser('bad name!', ghLookup(200, {})), /not a valid/)
  await assert.rejects(github.lookupUser('--x', ghLookup(200, {})), /not a valid/)
  await assert.rejects(github.lookupUser('ghost', ghLookup(404, {})), /No GitHub user/)
  await assert.rejects(github.lookupUser('acme', ghLookup(200, { id: 1, login: 'acme', type: 'Organization' })), /not a person/)
  await assert.rejects(github.lookupUser('limited', ghLookup(403, { message: 'rate limit' })), /Try again/)
})

test('a panel-added GitHub admin can sign in; a revoked or disabled one cannot', async () => {
  const added = admins.addGithub({ githubId: '4242', login: 'Helper', role: 'support' })
  assert.equal(added.githubId, '4242')
  assert.equal(admins.roleForGithub('4242'), 'support')
  assert.throws(() => admins.addGithub({ githubId: '4242', login: 'again', role: 'support' }), /already an admin/)

  const s = start()
  const who = await github.complete({ code: 'c', state: s.state, cookieHeader: s.cookieHeader }, ghFetch({ id: 4242, login: 'Helper' }), admins.roleForGithub)
  assert.equal(who.role, 'support')
  assert.ok(admins.githubLogin(who).token)

  admins.update(added.adminId, { disabled: true })
  const s2 = start()
  await assert.rejects(github.complete({ code: 'c', state: s2.state, cookieHeader: s2.cookieHeader }, ghFetch({ id: 4242, login: 'Helper' }), admins.roleForGithub), /not allowed/)

  admins.remove(added.adminId)
  assert.equal(admins.roleForGithub('4242'), undefined)
})

test('revoking ends the admin session immediately', () => {
  const a = admins.githubLogin({ githubId: '4243', login: 'temp', role: 'support' })
  assert.ok(admins.verifyToken(a.token))
  admins.remove(a.admin.adminId)
  assert.throws(() => admins.verifyToken(a.token), /no longer valid/)
})

test('routes: owner adds a GitHub admin by name, cannot add twice, cannot remove self, env admins cannot be deleted', async () => {
  const app = Fastify()
  await app.register(routes)
  const owner = admins.githubLogin({ githubId: '55604433', login: 'me', role: 'owner' })
  const H = { authorization: `Bearer ${owner.token}` }

  // the real lookup would call GitHub; stub it for the route test
  const real = global.fetch
  global.fetch = async (url) => ({ status: 200, ok: true, json: async () => ({ id: 9001, login: 'newperson', type: 'User' }) })
  try {
    const add = await app.inject({ method: 'POST', url: '/api/admin/admins/github', headers: H, payload: { login: 'newperson', role: 'viewer' } })
    assert.equal(add.statusCode, 200, add.body)
    assert.equal(add.json().data.githubId, '9001')
    assert.equal(add.json().data.role, 'viewer')
    const dup = await app.inject({ method: 'POST', url: '/api/admin/admins/github', headers: H, payload: { login: 'newperson' } })
    assert.equal(dup.statusCode, 400)
  } finally { global.fetch = real }

  const list = (await app.inject({ url: '/api/admin/admins', headers: H })).json().data
  const me = list.find(a => a.githubId === '55604433')
  const other = list.find(a => a.githubId === '9001')
  assert.equal(me.fromEnv, true)
  assert.equal(other.fromEnv, false)

  assert.equal((await app.inject({ method: 'DELETE', url: `/api/admin/admins/${me.adminId}`, headers: H })).statusCode, 400)
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/admin/admins/${me.adminId}`, headers: H, payload: { disabled: true } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/admin/admins/${other.adminId}`, headers: H })).statusCode, 200)

  // a viewer cannot manage admins
  const viewer = admins.githubLogin({ githubId: '777', login: 'v', role: 'viewer' })
  const denied = await app.inject({ method: 'POST', url: '/api/admin/admins/github', headers: { authorization: `Bearer ${viewer.token}` }, payload: { login: 'x' } })
  assert.equal(denied.statusCode, 403)
  await app.close()
})
