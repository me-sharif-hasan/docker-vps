'use strict'

const crypto = require('crypto')
const { createCollection } = require('./collection')

// User-supplied SSH PUBLIC keys (U4). The platform never stores a private
// key for these, so a leak of this file cannot give anyone access.

let keys = createCollection('ssh-keys.json')
function _reset () { keys = createCollection('ssh-keys.json') }

const MAX_KEYS_PER_ACCOUNT = 20
const ALLOWED = new Set(['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'])

function readString (buf, offset) {
  if (offset + 4 > buf.length) throw new Error('truncated')
  const len = buf.readUInt32BE(offset)
  if (len > buf.length - offset - 4) throw new Error('truncated')
  return { value: buf.subarray(offset + 4, offset + 4 + len), next: offset + 4 + len }
}

// Parses ONE "type base64 [comment]" line. Rejects authorized_keys option
// prefixes (command=, from=, ...) - accepting those would let a user run a
// forced command or alter how the platform's own key is treated.
function parsePublicKey (line) {
  const text = String(line || '').trim()
  if (!text || text.length > 4096 || /[\r\n]/.test(text)) throw new Error('Paste a single public key line')
  const parts = text.split(/\s+/)
  const [type, b64] = parts
  if (!ALLOWED.has(type)) throw new Error('Unsupported key type. Use ed25519, ecdsa or rsa.')
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Error('The key data is not valid')
  const blob = Buffer.from(b64, 'base64')

  let inner
  try {
    inner = readString(blob, 0)
    if (inner.value.toString('latin1') !== type) throw new Error('mismatch')
    if (type === 'ssh-rsa') {
      const e = readString(blob, inner.next)
      const n = readString(blob, e.next)
      let mod = n.value
      while (mod.length && mod[0] === 0) mod = mod.subarray(1)
      if (mod.length * 8 < 2048) throw new Error('RSA keys must be at least 2048 bits')
    } else if (type === 'ssh-ed25519') {
      const k = readString(blob, inner.next)
      if (k.value.length !== 32) throw new Error('bad ed25519 key')
    }
  } catch (err) {
    if (err.message.startsWith('RSA')) throw err
    throw new Error('The key data is not valid')
  }

  const comment = parts.slice(2).join(' ').replace(/[^\x20-\x7e]/g, '').slice(0, 100)
  return {
    type,
    publicKey: `${type} ${b64}`, // comment dropped: never trust user text inside authorized_keys
    comment,
    fingerprint: 'SHA256:' + crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')
  }
}

function listForAccount (accountId) { return keys.filter(k => k.accountId === accountId).sort((a, b) => a.addedAt - b.addedAt) }

function add (accountId, { publicKey, label, uuid = null }) {
  const parsed = parsePublicKey(publicKey)
  const mine = listForAccount(accountId)
  if (mine.length >= MAX_KEYS_PER_ACCOUNT) throw new Error(`You can add up to ${MAX_KEYS_PER_ACCOUNT} keys`)
  if (mine.some(k => k.fingerprint === parsed.fingerprint && k.uuid === uuid)) throw new Error('That key is already added')
  const cleanLabel = String(label || parsed.comment || 'My key').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 60) || 'My key'
  const rec = {
    keyId: crypto.randomUUID(), accountId, uuid, label: cleanLabel,
    type: parsed.type, publicKey: parsed.publicKey, fingerprint: parsed.fingerprint, addedAt: Date.now()
  }
  return keys.set(rec.keyId, rec)
}

function remove (accountId, keyId) {
  const k = keys.get(keyId)
  if (!k || k.accountId !== accountId) return null
  keys.remove(keyId)
  return k
}

function moveAccount (from, to) { for (const k of listForAccount(from)) keys.set(k.keyId, { ...k, accountId: to }) }

function removeAllForAccount (accountId) { for (const k of listForAccount(accountId)) keys.remove(k.keyId) }

// Keys that should be in a server's authorized_keys: those scoped to that
// server plus those scoped to all of the account's servers (uuid null).
function forServer (accountId, uuid) {
  return listForAccount(accountId).filter(k => k.uuid === null || k.uuid === uuid)
}

// authorized_keys content: the platform's own key first (the app and the
// gateway depend on it), then user keys. Never anything else.
function authorizedKeysContent (baseKey, userKeys) {
  const lines = [String(baseKey || '').trim(), ...userKeys.map(k => k.publicKey)].filter(Boolean)
  return lines.join('\n') + '\n'
}

module.exports = { _reset, parsePublicKey, listForAccount, add, remove, removeAllForAccount, moveAccount, forServer, authorizedKeysContent, MAX_KEYS_PER_ACCOUNT }
