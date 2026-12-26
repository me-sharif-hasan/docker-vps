'use strict'

const { spawn } = require('child_process')
const { PassThrough, Readable, pipeline } = require('stream')
const zlib = require('zlib')
const { NAME } = require('./pg-admin')

// A compressed SQL dump of one user database, held in memory to be mailed.

let override = null
const visits = new Map()

// A dump connects to the database, so it must not be mistaken for the owner using it.
function wasDumping (name) {
  const state = visits.get(name)
  if (state === 'done') visits.delete(name)
  return !!state
}
const setDumper = (fake) => { override = fake }

// A running pg_dump as a stream that errors, rather than ends, when the dump fails.
function pgDumpStream (name, timeoutMs) {
  if (!NAME.test(name)) throw new Error('Invalid database name')
  const url = new URL(process.env.PG_ADMIN_URL)
  // --role drops to the owner's own rights, so their objects never run with ours.
  const args = ['--host', url.hostname, '--port', url.port || '5432', '--username', decodeURIComponent(url.username),
    '--role', name, '--no-owner', '--no-privileges', '--no-password', name]
  const child = spawn('pg_dump', args, {
    env: { PATH: process.env.PATH, PGPASSWORD: decodeURIComponent(url.password) },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs
  })
  const out = new PassThrough()
  let errors = ''
  child.stderr.on('data', (c) => { errors = (errors + c).slice(-500) })
  child.on('error', (err) => out.destroy(err))
  child.stdout.pipe(out, { end: false })
  child.on('close', (code) => code === 0 ? out.end() : out.destroy(new Error(`pg_dump failed: ${errors.trim()}`)))
  out.on('close', () => child.kill())
  return out
}

// The whole dump compressed in memory, small enough to be mailed.
function pgDump (name, maxBytes) {
  return new Promise((resolve, reject) => {
    const source = pgDumpStream(name, 120_000)
    const gzip = zlib.createGzip()
    const chunks = []
    let size = 0
    pipeline(source, gzip, (err) => err ? reject(err) : resolve(Buffer.concat(chunks)))
    gzip.on('data', (c) => {
      size += c.length
      if (size > maxBytes) return source.destroy(new Error('The backup is too large to email'))
      chunks.push(c)
    })
  })
}

function openDump (name) {
  visits.set(name, 'running')
  const source = override
    ? Readable.from((async function * () { yield await override(name) })())
    : pgDumpStream(name, 30 * 60_000)
  source.once('close', () => visits.set(name, 'done'))
  return source
}

async function dump (name, maxBytes) {
  visits.set(name, 'running')
  try {
    return await (override || pgDump)(name, maxBytes)
  } finally {
    visits.set(name, 'done')
  }
}

module.exports = { dump, openDump, setDumper, wasDumping }
