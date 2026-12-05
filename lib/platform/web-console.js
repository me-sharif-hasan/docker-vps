'use strict'

const crypto = require('crypto')
const { Duplex } = require('stream')
const { Client } = require('ssh2')
const hostExec = require('../hosts/exec')
const placement = require('../hosts/placement')
const { sessions } = require('../session-store')
const persistedStore = require('../persisted-lab-store')
const secretBox = require('../secret-box')

// A terminal in the browser. The backend logs into the owner's server with the
// server's own access key (the one the app uses) and relays the terminal, so
// nobody has to handle a key. The key never leaves this process, and nothing
// typed or printed is ever logged or stored.

const LIMITS = {
  perAccount: 3,
  total: 40,
  idleMs: 20 * 60 * 1000, // nothing typed
  maxMs: 8 * 60 * 60 * 1000,
  unattachedMs: 30 * 1000, // opened or dropped, and no page is reading it
  bufferBytes: 256 * 1024,
  sweepMs: 10 * 1000
}

const consoles = new Map() // consoleId -> state
let sweeper = null

class ConsoleError extends Error {}

const clamp = (v, low, high, fallback) => (Number.isInteger(v) ? Math.min(high, Math.max(low, v)) : fallback)
const sizeOf = ({ cols, rows } = {}) => ({ cols: clamp(cols, 20, 500, 80), rows: clamp(rows, 5, 200, 24) })

function recordFor (uuid) {
  const record = persistedStore.findByUuid(uuid) || sessions.get(uuid)
  if (!record) throw new ConsoleError('Server not found')
  if (!record.privateKey || secretBox.isSealed(record.privateKey)) {
    throw new ConsoleError('This server\'s access key cannot be read. Contact support.')
  }
  return record
}

// On an extra host the server's SSH port is only open to that host itself, so
// the connection is carried through the host's own (pinned) SSH login.
function tunnelArgs (host, port) {
  const options = []
  const all = hostExec.SSH_OPTIONS(host)
  for (let i = 0; i < all.length; i += 2) {
    if (all[i + 1] !== 'ClearAllForwardings=yes') options.push(all[i], all[i + 1])
  }
  return [...options, '-W', `127.0.0.1:${Number(port)}`, `${host.sshUser}@${host.address}`]
}

function routeTo (record) {
  const host = placement.hostForRecord(record)
  if (hostExec.isLocal(host)) return { host: '127.0.0.1', port: record.sshPort }
  const child = hostExec.spawnPlain('ssh', tunnelArgs(host, record.sshPort), { stdio: ['pipe', 'pipe', 'ignore'] })
  const sock = Duplex.from({ readable: child.stdout, writable: child.stdin })
  child.on('error', (err) => sock.destroy(err))
  sock.on('error', () => {})
  sock.once('close', () => child.kill())
  return { sock }
}

function connectShell (record, size) {
  return new Promise((resolve, reject) => {
    const client = new Client()
    const route = routeTo(record)
    const fail = (err) => { client.end(); route.sock?.destroy(); reject(err) }
    client.once('error', fail)
    client.once('close', () => fail(new Error('closed')))
    client.once('ready', () => {
      client.shell({ term: 'xterm-256color', ...size }, (err, channel) => {
        if (err) return fail(err)
        client.removeAllListeners('error')
        client.removeAllListeners('close')
        client.on('error', () => channel.destroy())
        resolve({ client, channel, route })
      })
    })
    client.connect({ ...route, username: 'labuser', privateKey: record.privateKey, readyTimeout: 15000, keepaliveInterval: 20000 })
  })
}

function startSweeper () {
  if (sweeper) return
  sweeper = setInterval(() => sweep(), LIMITS.sweepMs)
  sweeper.unref()
}

function sweep (now = Date.now()) {
  for (const c of consoles.values()) {
    if (!c.stillAllowed()) close(c.consoleId, 'Your session ended or the server stopped.')
    else if (now - c.openedAt > LIMITS.maxMs) close(c.consoleId, 'Closed after 8 hours. Open a new console to continue.')
    else if (now - c.lastInputAt > LIMITS.idleMs) close(c.consoleId, 'Closed after 20 minutes without typing.')
    else if (!c.viewer && now - c.detachedAt > LIMITS.unattachedMs) close(c.consoleId, 'Closed because the page went away.')
  }
  if (consoles.size === 0 && sweeper) { clearInterval(sweeper); sweeper = null }
}

// stillAllowed(): false once the panel session is revoked or the server is no
// longer this account's running server.
async function open ({ uuid, accountId, sid, cols, rows, stillAllowed = () => true, onClose = () => {} }) {
  const mine = [...consoles.values()].filter(c => c.accountId === accountId)
  if (mine.length >= LIMITS.perAccount) throw new ConsoleError(`You already have ${LIMITS.perAccount} consoles open. Close one first.`)
  if (consoles.size >= LIMITS.total) throw new ConsoleError('All web consoles are busy. Try again in a few minutes.')

  const consoleId = crypto.randomUUID()
  const now = Date.now()
  const state = {
    consoleId, uuid, accountId, sid, stillAllowed, onClose,
    openedAt: now, lastInputAt: now, detachedAt: now,
    viewer: null, pending: [], pendingBytes: 0, client: null, channel: null, route: null
  }
  consoles.set(consoleId, state) // holds the slot while connecting
  try {
    Object.assign(state, await connectShell(recordFor(uuid), sizeOf({ cols, rows })))
  } catch (err) {
    consoles.delete(consoleId)
    if (err instanceof ConsoleError) throw err
    const failed = new ConsoleError('The console could not connect. If the server just started, wait a few seconds and try again.')
    failed.cause = err
    throw failed
  }

  const output = (chunk) => {
    if (state.viewer) {
      if (state.viewer.output(chunk) === false) state.channel.pause()
      return
    }
    state.pending.push(chunk)
    state.pendingBytes += chunk.length
    while (state.pendingBytes > LIMITS.bufferBytes && state.pending.length > 1) state.pendingBytes -= state.pending.shift().length
  }
  state.channel.on('data', output)
  state.channel.stderr.on('data', output)
  state.channel.once('close', () => close(consoleId, 'The session ended.'))
  startSweeper()
  return { consoleId }
}

// Every other call is scoped to the account AND the panel session that opened it.
function find (consoleId, accountId, sid) {
  const c = consoles.get(consoleId)
  return c && c.accountId === accountId && c.sid === sid && c.channel ? c : null
}

// viewer: { output(Buffer) -> false when its buffer is full, end(reason) }
function attach (c, viewer) {
  if (c.viewer) c.viewer.end('This console was opened somewhere else.')
  c.viewer = viewer
  for (const chunk of c.pending) viewer.output(chunk)
  c.pending = []; c.pendingBytes = 0
  c.channel.resume()
  return {
    drained: () => c.channel.resume(),
    detach: () => { if (c.viewer === viewer) { c.viewer = null; c.detachedAt = Date.now() } }
  }
}

function write (c, data) {
  c.lastInputAt = Date.now()
  c.channel.write(data)
}

function resize (c, size) {
  const { cols, rows } = sizeOf(size)
  c.channel.setWindow(rows, cols, 0, 0)
}

function close (consoleId, reason = 'Closed.') {
  const c = consoles.get(consoleId)
  if (!c) return false
  consoles.delete(consoleId)
  c.viewer?.end(reason)
  c.viewer = null
  c.channel?.removeAllListeners('close')
  c.client?.end()
  c.route?.sock?.destroy()
  c.onClose(reason)
  return true
}

function closeForSession (sid) {
  for (const c of [...consoles.values()]) if (c.sid === sid) close(c.consoleId, 'You signed out.')
}

function _reset () { for (const id of [...consoles.keys()]) close(id); sweep() }

module.exports = { open, find, attach, write, resize, close, closeForSession, sweep, tunnelArgs, sizeOf, ConsoleError, LIMITS, _reset }
