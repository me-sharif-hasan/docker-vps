'use strict'

const crypto = require('crypto')
const jwt = require('jsonwebtoken')
const clients = require('./clients')

// OAuth 2.0 client-credentials grant (RFC 6749 section 4.4): a server sends
// its client id and secret and gets a short-lived bearer token. The token is a
// signed JWT, but it is NEVER enough on its own: every request also checks
// that the credential behind it is still active, so revoking a key in the
// admin panel works immediately, not when the token expires.

const TTL_SECONDS = 3600
const ISSUER = 'serverkit-api'
const AUDIENCE = 'serverkit-api-v1'
const SCOPE = 'vms'

class OAuthError extends Error {
  constructor (status, error, description) { super(description); this.status = status; this.error = error }
}

// Not the same key as the app's own tokens, even though it derives from the same secret.
function signingKey () {
  if (!process.env.JWT_SECRET) throw new OAuthError(503, 'server_error', 'The API is not configured on this server.')
  return crypto.createHash('sha256').update(`serverkit-api-v1|${process.env.JWT_SECRET}`).digest()
}

// client_id and client_secret come from HTTP Basic or from the request body.
function credentialsFrom (request) {
  const basic = /^Basic (.+)$/i.exec(request.headers.authorization || '')
  if (basic) {
    const decoded = Buffer.from(basic[1], 'base64').toString('utf8')
    const i = decoded.indexOf(':')
    if (i > 0) return { id: decoded.slice(0, i), secret: decoded.slice(i + 1) }
  }
  const body = request.body || {}
  return { id: body.client_id, secret: body.client_secret }
}

function issue (request) {
  const body = request.body || {}
  if (body.grant_type !== 'client_credentials') throw new OAuthError(400, 'unsupported_grant_type', 'Only grant_type=client_credentials is supported.')
  const { id, secret } = credentialsFrom(request)
  if (!id || !secret) throw new OAuthError(401, 'invalid_client', 'Send client_id and client_secret (in the body, or as HTTP Basic).')
  const found = clients.authenticate(id, secret)
  if (!found) throw new OAuthError(401, 'invalid_client', 'The client id or secret is wrong, or the key was revoked.')
  if (found.client.status !== 'active') throw new OAuthError(403, 'access_denied', 'This API account is suspended.')
  clients.touchKey(found.key.keyId)
  const token = jwt.sign({ scope: SCOPE, kid: found.key.keyId }, signingKey(), {
    algorithm: 'HS256', expiresIn: TTL_SECONDS, issuer: ISSUER, audience: AUDIENCE, subject: found.client.clientId, jwtid: crypto.randomUUID()
  })
  return { access_token: token, token_type: 'Bearer', expires_in: TTL_SECONDS, scope: SCOPE, client: found.client, key: found.key }
}

// For every API request. Returns { client, key } or throws OAuthError.
function verify (header) {
  const m = /^Bearer (.+)$/i.exec(header || '')
  if (!m) throw new OAuthError(401, 'invalid_token', 'Send Authorization: Bearer <access_token>.')
  let payload
  try {
    payload = jwt.verify(m[1], signingKey(), { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE })
  } catch (err) {
    if (err instanceof OAuthError) throw err
    throw new OAuthError(401, 'invalid_token', err.name === 'TokenExpiredError' ? 'The access token expired. Request a new one.' : 'The access token is not valid.')
  }
  const key = clients.getKey(payload.kid)
  const client = clients.get(payload.sub)
  if (!key || key.revokedAt || !client || key.clientId !== client.clientId) throw new OAuthError(401, 'invalid_token', 'This key was revoked.')
  if (client.status !== 'active') throw new OAuthError(403, 'access_denied', 'This API account is suspended.')
  return { client, key }
}

module.exports = { TTL_SECONDS, OAuthError, issue, verify }
