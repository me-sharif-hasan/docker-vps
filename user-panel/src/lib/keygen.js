// SSH key pairs made in the browser with WebCrypto. The private half is only
// ever handed to the person downloading it; it is never sent to the server.

const text = new TextEncoder()

function concat (...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}

function uint32 (n) {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, n)
  return b
}

// SSH wire format: a 4 byte length, then the bytes.
const str = (v) => { const b = typeof v === 'string' ? text.encode(v) : v; return concat(uint32(b.length), b) }

// A positive big integer: no leading zeros, one added back if the top bit is set.
function mpint (bytes) {
  let i = 0
  while (i < bytes.length - 1 && bytes[i] === 0) i++
  const v = bytes.subarray(i)
  return str(v[0] & 0x80 ? concat(new Uint8Array(1), v) : v)
}

function base64 (bytes) {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s)
}

const fromBase64Url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

const pem = (label, bytes, width) =>
  `-----BEGIN ${label}-----\n${base64(bytes).match(new RegExp(`.{1,${width}}`, 'g')).join('\n')}\n-----END ${label}-----\n`

// The only private key format OpenSSH reads for ed25519 (unencrypted).
function openSshEd25519 (seed, pub, comment) {
  const blob = concat(str('ssh-ed25519'), str(pub))
  const check = crypto.getRandomValues(new Uint8Array(4))
  let inner = concat(check, check, str('ssh-ed25519'), str(pub), str(concat(seed, pub)), str(comment))
  const padding = (8 - (inner.length % 8)) % 8
  inner = concat(inner, Uint8Array.from({ length: padding }, (_, i) => i + 1))
  const file = concat(text.encode('openssh-key-v1\0'), str('none'), str('none'), str(''), uint32(1), str(blob), str(inner))
  return { blob, privateKey: pem('OPENSSH PRIVATE KEY', file, 70) }
}

async function ed25519 (comment) {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  return openSshEd25519(pkcs8.subarray(pkcs8.length - 32), pub, comment)
}

async function rsa () {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify'])
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
  const blob = concat(str('ssh-rsa'), mpint(fromBase64Url(jwk.e)), mpint(fromBase64Url(jwk.n)))
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  return { blob, privateKey: pem('PRIVATE KEY', pkcs8, 64) }
}

export const KEY_TYPES = [
  { id: 'ed25519', name: 'Ed25519', about: 'Recommended. Small and fast.', file: 'serverkit_ed25519' },
  { id: 'rsa', name: 'RSA 3072', about: 'For older SSH clients.', file: 'serverkit_rsa' }
]

export async function generateKeyPair (type = 'ed25519', comment = 'serverkit-panel') {
  const safe = comment.replace(/[^\x21-\x7e]+/g, '-').slice(0, 60) || 'serverkit-panel'
  const make = type === 'rsa' ? rsa : ed25519
  let made
  try {
    made = await make(safe)
  } catch (err) {
    if (type === 'ed25519') throw new Error('This browser cannot make Ed25519 keys. Choose RSA, or update your browser.')
    throw err
  }
  const sshType = type === 'rsa' ? 'ssh-rsa' : 'ssh-ed25519'
  return {
    privateKey: made.privateKey,
    publicKey: `${sshType} ${base64(made.blob)} ${safe}`,
    fileName: KEY_TYPES.find((k) => k.id === type)?.file || 'serverkit_key'
  }
}

const TYPES = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521))$/

// What people really paste: a wrapped line, a PuTTY / RFC 4716 block, or the
// wrong file. Returns { publicKey } ready to send, or { problem } in words.
export function readPastedKey (input) {
  const value = String(input || '').replace(/\u00a0/g, ' ').trim()
  if (!value) return { publicKey: '' }
  if (/PRIVATE KEY|PuTTY-User-Key-File/i.test(value)) {
    return { problem: 'That is a private key. Keep it secret and paste the public half instead (the file ending in .pub).', secret: true }
  }
  if (/BEGIN SSH2 PUBLIC KEY/.test(value)) {
    const lines = value.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('----'))
    let body = ''
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes(':')) { while (lines[i]?.endsWith('\\')) i++; continue }
      body += lines[i]
    }
    try {
      const bytes = Uint8Array.from(atob(body), (c) => c.charCodeAt(0))
      const length = new DataView(bytes.buffer).getUint32(0)
      const type = String.fromCharCode(...bytes.subarray(4, 4 + length))
      if (TYPES.test(type)) return { publicKey: `${type} ${body}` }
    } catch { /* fall through to the general message */ }
    return { problem: 'That PuTTY key could not be read. In PuTTYgen, copy the line from the box at the top instead.' }
  }
  const lines = value.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean)
  if (!TYPES.test(value.split(/\s+/)[0])) {
    return { problem: 'A public key starts with ssh-ed25519, ecdsa-sha2-… or ssh-rsa. No key yet? Generate one above.' }
  }
  if (lines.filter((l) => TYPES.test(l.split(/\s+/)[0])).length > 1) return { problem: 'Add one key at a time.' }
  // A key wrapped over several lines: glue the base64 back together.
  const [first, ...wrapped] = lines
  const joined = TYPES.test(first) ? `${first} ${wrapped.join('')}` : lines.join('')
  return { publicKey: joined }
}
