'use strict'

const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const hostExec = require('./hosts/exec')

// Reaches any TCP port INSIDE a running lab from the master, without opening
// or publishing anything. A container only publishes 22 and 443, and a
// published port cannot be added to a running container, so instead:
//
//   * a relay process enters the lab's network namespace (nsenter) and listens
//     on a UNIX socket, forwarding every connection to 127.0.0.1:<port> there;
//   * the socket file lives on the host filesystem (nsenter -n leaves the mount
//     namespace alone), so the app connects to it like any local socket.
//
// One relay per (server, port), started on first use, replaced when the
// container restarts (its network namespace, and so its pid, changes) and
// closed after a while unused. Sockets are owned by the app user, mode 0600.

const DIR = process.env.LABS_RELAY_DIR || '/var/tmp/serverkit-edge'
const PID_TTL_MS = 10_000
const IDLE_MS = 10 * 60_000
const READY_MS = 3000

const relays = new Map() // `${uuid}:${port}` -> { child, file, pid, lastUsed, starting }
const pids = new Map() // uuid -> { pid, at }

const sockName = (uuid, port) => `${uuid.replace(/[^a-f0-9]/gi, '').slice(0, 12)}-${port}.sock`

async function containerPid (uuid, { fresh = false } = {}) {
  const hit = pids.get(uuid)
  if (!fresh && hit && Date.now() - hit.at < PID_TTL_MS) return hit.pid
  const { stdout } = await hostExec.podman(['inspect', '-f', '{{.State.Pid}}', `lab-${uuid}`])
  const pid = Number(String(stdout).trim())
  if (!Number.isInteger(pid) || pid <= 1) throw new Error('The server is not running')
  pids.set(uuid, { pid, at: Date.now() })
  return pid
}

function stop (key) {
  const r = relays.get(key)
  if (!r) return
  relays.delete(key)
  try { r.child.kill('SIGTERM') } catch { /* already gone */ }
  fs.rm(r.file, { force: true }, () => {})
}

async function waitForFile (file) {
  const end = Date.now() + READY_MS
  while (Date.now() < end) {
    if (fs.existsSync(file)) return
    await new Promise(r => setTimeout(r, 40))
  }
  throw new Error('The relay did not start')
}

async function ensureRelay (uuid, port, { fresh = false } = {}) {
  const key = `${uuid}:${port}`
  const pid = await containerPid(uuid, { fresh })
  const have = relays.get(key)
  if (have && have.pid === pid && have.child.exitCode === null) {
    have.lastUsed = Date.now()
    if (have.starting) await have.starting
    return have.file
  }
  if (have) stop(key) // container was restarted: the old one sits in a dead namespace

  fs.mkdirSync(DIR, { recursive: true, mode: 0o755 })
  const file = path.join(DIR, sockName(uuid, port))
  const child = hostExec.spawnSudo([
    'nsenter', '-t', String(pid), '-n', '--',
    'socat', `UNIX-LISTEN:${file},fork,unlink-early,mode=0600,user=${os.userInfo().username}`, `TCP:127.0.0.1:${port}`
  ], { stdio: 'ignore' })
  const entry = { child, file, pid, lastUsed: Date.now(), starting: null }
  child.on('exit', () => { if (relays.get(key) === entry) relays.delete(key) })
  child.on('error', () => { if (relays.get(key) === entry) relays.delete(key) })
  relays.set(key, entry)
  entry.starting = waitForFile(file).finally(() => { entry.starting = null })
  try { await entry.starting } catch (err) { stop(key); throw err }
  return file
}

// A connected socket to <port> inside the server. One retry with a fresh pid
// covers a container that restarted since we last looked.
async function connect (uuid, port) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const file = await ensureRelay(uuid, port, { fresh: attempt > 0 })
      return await new Promise((resolve, reject) => {
        const s = net.connect({ path: file })
        s.once('connect', () => { s.removeListener('error', reject); resolve(s) })
        s.once('error', reject)
      })
    } catch (err) {
      stop(`${uuid}:${port}`)
      if (attempt === 1) throw err
    }
  }
}

// Forgets every relay of one server (it was stopped, deleted or rebuilt).
function dropServer (uuid) {
  pids.delete(uuid)
  for (const key of [...relays.keys()]) if (key.startsWith(`${uuid}:`)) stop(key)
}

function stopAll () { for (const key of [...relays.keys()]) stop(key) }

function start () {
  // relays from a previous run of the app are orphans: nothing tracks them
  hostExec.sudo(['pkill', '-f', `socat UNIX-LISTEN:${DIR}/`]).catch(() => {})
  const sweep = setInterval(() => {
    for (const [key, r] of relays) if (Date.now() - r.lastUsed > IDLE_MS) stop(key)
  }, 60_000)
  sweep.unref()
  process.once('exit', stopAll)
}

module.exports = { connect, dropServer, stopAll, start, containerPid, _relays: relays }
