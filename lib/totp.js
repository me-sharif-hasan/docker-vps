'use strict'

const crypto = require('crypto')

// RFC 6238 time-based one-time passwords (HMAC-SHA1, 30 s, 6 digits) - what
// Google Authenticator, Aegis, 1Password etc. all speak. Used for optional
// 2FA on user accounts and for admin accounts.

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function base32Encode (buf) {
  let bits = 0; let value = 0; let out = ''
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5 }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out
}

function base32Decode (str) {
  let bits = 0; let value = 0; const out = []
  for (const ch of str.toUpperCase().replace(/=+$/, '').replace(/\s/g, '')) {
    const idx = B32.indexOf(ch)
    if (idx === -1) throw new Error('Invalid base32')
    value = (value << 5) | idx; bits += 5
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8 }
  }
  return Buffer.from(out)
}

function generateSecret () {
  return base32Encode(crypto.randomBytes(20))
}

function hotp (secretB32, counter, digits = 6) {
  const key = base32Decode(secretB32)
  const buf = Buffer.alloc(8)
  buf.writeBigUInt64BE(BigInt(counter))
  const h = crypto.createHmac('sha1', key).update(buf).digest()
  const offset = h[h.length - 1] & 0x0f
  const bin = ((h[offset] & 0x7f) << 24) | (h[offset + 1] << 16) | (h[offset + 2] << 8) | h[offset + 3]
  return String(bin % 10 ** digits).padStart(digits, '0')
}

function code (secretB32, now = Date.now(), { step = 30, digits = 6 } = {}) {
  return hotp(secretB32, Math.floor(now / 1000 / step), digits)
}

// Accepts the current step and one either side (clock drift). Constant-time
// compare. Returns the matched step counter (callers store it to stop a code
// being replayed) or null.
function verify (secretB32, input, now = Date.now(), { step = 30, digits = 6, window = 1 } = {}) {
  const clean = String(input || '').replace(/\s/g, '')
  if (!/^\d+$/.test(clean) || clean.length !== digits) return null
  const counter = Math.floor(now / 1000 / step)
  for (let w = -window; w <= window; w++) {
    const expected = hotp(secretB32, counter + w, digits)
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(clean))) return counter + w
  }
  return null
}

function otpauthUri (secretB32, label, issuer = 'ServerKit Labs') {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(label)}` +
    `?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`
}

module.exports = { generateSecret, code, verify, otpauthUri, base32Encode, base32Decode }
