'use strict'

const crypto = require('crypto')
const { promisify } = require('util')

// Panel passwords, stored only as salted scrypt hashes.
// Format: scrypt$N$r$p$saltBase64$hashBase64

const scrypt = promisify(crypto.scrypt)

const MIN_LENGTH = 8
const MAX_LENGTH = 128
const PARAMS = { N: 16384, r: 8, p: 1 }
const KEY_LENGTH = 64

function assertAcceptable (password) {
  if (typeof password !== 'string' || password.length < MIN_LENGTH) {
    throw new Error(`Use a password of at least ${MIN_LENGTH} characters`)
  }
  if (password.length > MAX_LENGTH) throw new Error(`Use a password of at most ${MAX_LENGTH} characters`)
}

async function hash (password) {
  assertAcceptable(password)
  const salt = crypto.randomBytes(16)
  const key = await scrypt(password.normalize('NFKC'), salt, KEY_LENGTH, PARAMS)
  return ['scrypt', PARAMS.N, PARAMS.r, PARAMS.p, salt.toString('base64'), key.toString('base64')].join('$')
}

async function verify (password, stored) {
  if (typeof password !== 'string' || password.length > MAX_LENGTH || typeof stored !== 'string') return false
  const [scheme, N, r, p, salt, expected] = stored.split('$')
  if (scheme !== 'scrypt' || !expected) return false
  const want = Buffer.from(expected, 'base64')
  const got = await scrypt(password.normalize('NFKC'), Buffer.from(salt, 'base64'), want.length, { N: Number(N), r: Number(r), p: Number(p) })
  return crypto.timingSafeEqual(got, want)
}

module.exports = { hash, verify, assertAcceptable, MIN_LENGTH, MAX_LENGTH }
