'use strict'

const { spawn } = require('child_process')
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

function pgDump (name, maxBytes) {
  if (!NAME.test(name)) return Promise.reject(new Error('Invalid database name'))
  const url = new URL(process.env.PG_ADMIN_URL)
  // --role drops to the owner's own rights, so their objects never run with ours.
  const args = ['--host', url.hostname, '--port', url.port || '5432', '--username', decodeURIComponent(url.username),
    '--role', name, '--no-owner', '--no-privileges', '--no-password', name]
  return new Promise((resolve, reject) => {
    const child = spawn('pg_dump', args, {
      env: { PATH: process.env.PATH, PGPASSWORD: decodeURIComponent(url.password) },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000
    })
    const gzip = zlib.createGzip()
    const chunks = []
    let size = 0
    let errors = ''
    let failed = false
    const fail = (err) => { if (!failed) { failed = true; child.kill(); reject(err) } }
    gzip.on('data', (c) => {
      size += c.length
      if (size > maxBytes) return fail(new Error('The backup is too large to email'))
      chunks.push(c)
    })
    gzip.on('error', fail)
    child.stderr.on('data', (c) => { errors = (errors + c).slice(-500) })
    child.on('error', fail)
    child.stdout.pipe(gzip)
    const exited = new Promise((done) => child.on('close', done))
    gzip.on('end', async () => {
      const code = await exited
      if (code !== 0) return fail(new Error(`pg_dump failed: ${errors.trim()}`))
      if (!failed) resolve(Buffer.concat(chunks))
    })
  })
}

async function dump (name, maxBytes) {
  visits.set(name, 'running')
  try {
    return await (override || pgDump)(name, maxBytes)
  } finally {
    visits.set(name, 'done')
  }
}

module.exports = { dump, setDumper, wasDumping }
