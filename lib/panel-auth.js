'use strict'

const crypto = require('crypto')
const jwt = require('jsonwebtoken')

// Sign-in for the user panel (user-panel/). The panel has no passwords: the
// ServerKit app, which already holds a valid /labs JWT plus the uuid and
// deviceId of the user's server, asks for a short one-time pairing code and
// the user types it into the web panel. The code is exchanged for a panel
// session token (or, when the account has 2FA, a short challenge first).
//
// Panel tokens are signed with a key derived from JWT_SECRET, so a panel
// token can never pass the /labs/* bearer guard (which verifies with the
// plain JWT_SECRET) and vice versa. Each token carries a session id (sid) so
// a session can be listed and revoked server-side.

const CODE_TTL_MS = 5 * 60 * 1000
const MAX_ACTIVE_CODES_PER_DEVICE = 3
const PANEL_TOKEN_EXPIRY = '12h'
const CHALLENGE_EXPIRY = '5m'
// No 0/O/1/I/L: the code is read off a phone screen and typed by hand.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 8

const codes = new Map() // code -> { deviceId, expiresAt }

function panelSecret () {
  const base = process.env.JWT_SECRET
  if (!base) throw new Error('JWT_SECRET env var not set')
  return `${base}:panel`
}

function randomCode () {
  let out = ''
  for (let i = 0; i < CODE_LENGTH; i++) out += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]
  return out
}

function purgeExpired (now) {
  for (const [code, rec] of codes) if (rec.expiresAt <= now) codes.delete(code)
}

function normalizeCode (input) {
  return String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

function createPairingCode (deviceId, now = Date.now()) {
  if (!deviceId || typeof deviceId !== 'string') throw new Error('deviceId required')
  purgeExpired(now)

  const active = [...codes.entries()].filter(([, rec]) => rec.deviceId === deviceId)
  if (active.length >= MAX_ACTIVE_CODES_PER_DEVICE) {
    // Drop this device's oldest code rather than refuse: a user who taps
    // "show code" a few times should always get a working one.
    active.sort((a, b) => a[1].expiresAt - b[1].expiresAt)
    codes.delete(active[0][0])
  }

  let code
  do { code = randomCode() } while (codes.has(code))
  const expiresAt = now + CODE_TTL_MS
  codes.set(code, { deviceId, expiresAt })
  return { code, expiresAt }
}

// Single use: a successful redeem deletes the code.
function redeemPairingCode (input, now = Date.now()) {
  purgeExpired(now)
  const code = normalizeCode(input)
  const rec = codes.get(code)
  if (!rec) return null
  codes.delete(code)
  return { deviceId: rec.deviceId }
}

function signPanelToken ({ deviceId, accountId, sid }) {
  return jwt.sign({ deviceId, accountId, sid, scope: 'panel' }, panelSecret(), { expiresIn: PANEL_TOKEN_EXPIRY })
}

function verifyPanelToken (token) {
  const payload = jwt.verify(token, panelSecret())
  if (payload.scope !== 'panel' || !payload.deviceId || !payload.accountId || !payload.sid) throw new Error('Not a panel token')
  return payload
}

// Between "code accepted" and "2FA code accepted". Cannot be used as a
// session token (different scope).
function signChallenge ({ deviceId, accountId }) {
  return jwt.sign({ deviceId, accountId, scope: 'panel-2fa' }, panelSecret(), { expiresIn: CHALLENGE_EXPIRY })
}

function verifyChallenge (token) {
  const payload = jwt.verify(token, panelSecret())
  if (payload.scope !== 'panel-2fa') throw new Error('Not a challenge token')
  return payload
}

module.exports = {
  CODE_TTL_MS,
  createPairingCode,
  redeemPairingCode,
  signPanelToken,
  verifyPanelToken,
  signChallenge,
  verifyChallenge
}
