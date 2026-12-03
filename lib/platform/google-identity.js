'use strict'

const { OAuth2Client } = require('google-auth-library')

// Verifies a Google ID token sent by the app or the web panel. The client's
// own claim of an email or account is never trusted: only what Google signed
// for one of OUR OAuth client ids (GOOGLE_WEB_CLIENT_ID, comma separated).

const client = new OAuth2Client()

async function googleVerify (idToken, audience) {
  const ticket = await client.verifyIdToken({ idToken, audience })
  return ticket.getPayload()
}

let verifier = googleVerify

// Test seam: lets tests stand in for Google.
function _setVerifier (fn) { verifier = fn || googleVerify }

function clientIds () {
  return String(process.env.GOOGLE_WEB_CLIENT_ID || '').split(',').map(s => s.trim()).filter(Boolean)
}

const isConfigured = () => clientIds().length > 0

class GoogleIdentityError extends Error {
  constructor (message, statusCode) {
    super(message)
    this.statusCode = statusCode
  }
}

async function verifyIdToken (idToken) {
  if (!isConfigured()) throw new GoogleIdentityError('Google sign-in is not set up yet', 503)
  let payload
  try {
    payload = await verifier(idToken, clientIds())
  } catch {
    throw new GoogleIdentityError('Google sign-in could not be confirmed. Try again.', 401)
  }
  if (!payload || !payload.sub || !payload.email || payload.email_verified !== true) {
    throw new GoogleIdentityError('That Google account has no verified email', 401)
  }
  return { sub: String(payload.sub), email: String(payload.email).trim().toLowerCase() }
}

module.exports = { verifyIdToken, isConfigured, clientIds, GoogleIdentityError, _setVerifier }
