'use strict'

const crypto = require('crypto')
const jwt = require('jsonwebtoken')

// "Sign in with GitHub" for the admin panel. Only GitHub accounts whose
// numeric id is listed in ADMIN_GITHUB_IDS can get in. Ids, not login names:
// a login can be renamed and then claimed by somebody else, an id cannot.
//
//   ADMIN_GITHUB_IDS=55604433                      one owner
//   ADMIN_GITHUB_IDS=55604433,998877:support       owner (default) + a support admin
//   GITHUB_OAUTH_CLIENT_ID / GITHUB_OAUTH_CLIENT_SECRET   from the OAuth App
//   PUBLIC_BASE_URL (default https://serverkitlabs.iishanto.com)
//
// Flow: /start sets a short-lived HttpOnly cookie holding a random nonce and
// sends the browser to GitHub with a signed `state` that contains the same
// nonce. /callback only continues if the cookie and the state agree, which is
// what stops somebody else's authorisation code being pushed into your
// session (login CSRF).

const STATE_TTL_S = 600
const COOKIE = 'sk_gh_nonce'
const ROLES = ['owner', 'support', 'viewer']

const clientId = () => process.env.GITHUB_OAUTH_CLIENT_ID || ''
const clientSecret = () => process.env.GITHUB_OAUTH_CLIENT_SECRET || ''
const baseUrl = () => (process.env.PUBLIC_BASE_URL || 'https://serverkitlabs.iishanto.com').replace(/\/+$/, '')
const callbackUrl = () => `${baseUrl()}/api/admin/auth/github/callback`
const stateSecret = () => {
  if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET env var not set')
  return `${process.env.JWT_SECRET}:github-state`
}

// "id" or "id:role", comma separated. Bad entries are ignored, never widened.
function allowlist () {
  const out = new Map()
  for (const part of String(process.env.ADMIN_GITHUB_IDS || '').split(',')) {
    const [id, role = 'owner'] = part.trim().split(':').map(s => s.trim())
    if (/^\d{1,20}$/.test(id) && ROLES.includes(role)) out.set(id, role)
  }
  return out
}

const enabled = () => !!(clientId() && clientSecret() && allowlist().size > 0)

function begin () {
  const nonce = crypto.randomBytes(16).toString('hex')
  const state = jwt.sign({ n: nonce }, stateSecret(), { expiresIn: STATE_TTL_S })
  const url = 'https://github.com/login/oauth/authorize?' + new URLSearchParams({
    client_id: clientId(), redirect_uri: callbackUrl(), state, scope: 'read:user', allow_signup: 'false'
  })
  return { url, nonce, cookieMaxAge: STATE_TTL_S }
}

function readCookie (header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim())
  }
  return ''
}

function safeEqual (a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b))
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

// Checks the state/cookie pair, swaps the code for a GitHub token, reads who
// that is, and decides. Returns { githubId, login, role } or throws a plain
// message that is safe to show. `doFetch` is injectable for tests.
async function complete ({ code, state, cookieHeader }, doFetch = fetch) {
  let nonce
  try { nonce = jwt.verify(String(state || ''), stateSecret()).n } catch { throw new Error('Sign-in expired. Start again.') }
  if (!safeEqual(readCookie(cookieHeader, COOKIE), nonce)) throw new Error('Sign-in did not start in this browser. Start again.')
  if (!code || typeof code !== 'string') throw new Error('GitHub did not return a code')

  const tokenRes = await doFetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: clientId(), client_secret: clientSecret(), code, redirect_uri: callbackUrl() }),
    signal: AbortSignal.timeout(10000)
  })
  const tokenJson = await tokenRes.json().catch(() => ({}))
  if (!tokenRes.ok || !tokenJson.access_token) throw new Error('GitHub refused the code')

  const userRes = await doFetch('https://api.github.com/user', {
    headers: { Authorization: `Bearer ${tokenJson.access_token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'serverkit-labs-admin' },
    signal: AbortSignal.timeout(10000)
  })
  const user = await userRes.json().catch(() => ({}))
  if (!userRes.ok || !Number.isInteger(user.id) || typeof user.login !== 'string') throw new Error('Could not read your GitHub account')

  const role = allowlist().get(String(user.id))
  if (!role) throw new Error('This GitHub account is not allowed to use the admin panel')
  return { githubId: String(user.id), login: user.login, role }
}

module.exports = { COOKIE, enabled, begin, complete, callbackUrl, allowlist, readCookie }
