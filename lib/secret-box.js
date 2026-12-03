'use strict'

const crypto = require('crypto')

// Encrypts secrets (SSH private keys) before they are written to disk.
//
// Key: LABS_DATA_KEY env var, 32 bytes as 64 hex chars or base64. When it
// is not set, values pass through as plaintext exactly like before, so
// deploying this code changes nothing until the key is configured.
//
// WARNING for operators: if the key is lost, every sealed value is
// unrecoverable. Keep a copy somewhere that is not this server.
//
// Format: "enc:v1:" + base64(iv[12] | authTag[16] | ciphertext)

const PREFIX = 'enc:v1:'

function loadKey () {
  const raw = process.env.LABS_DATA_KEY
  if (!raw) return null
  const buf = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64')
  if (buf.length !== 32) throw new Error('LABS_DATA_KEY must be 32 bytes (64 hex chars or base64)')
  return buf
}

function isSealed (value) {
  return typeof value === 'string' && value.startsWith(PREFIX)
}

// No key configured, or already sealed: returned unchanged.
function seal (plain) {
  const key = loadKey()
  if (!key || typeof plain !== 'string' || isSealed(plain)) return plain
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64')
}

// Not sealed: returned unchanged (migration from plaintext). Sealed but it
// cannot be opened (no key, wrong key, tampered): returned UNCHANGED, still
// sealed, so a later save writes the same ciphertext back instead of
// destroying it. Callers must check isSealed() before using the value.
function open (value) {
  if (!isSealed(value)) return value
  let key
  try { key = loadKey() } catch { return value }
  if (!key) return value
  try {
    const raw = Buffer.from(value.slice(PREFIX.length), 'base64')
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
    decipher.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
  } catch {
    return value
  }
}

module.exports = { seal, open, isSealed }
