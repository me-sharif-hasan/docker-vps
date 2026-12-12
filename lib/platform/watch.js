'use strict'

// Tells the operator, once, when something starts to threaten revenue or
// reputation, and again when it is over. What has already been said is kept on
// disk, so a restart neither repeats nor forgets it.

const fs = require('fs')
const os = require('os')
const net = require('net')

const persistedStore = require('../persisted-lab-store')
const verifiedEntitlements = require('../verified-entitlement-store')
const hostExec = require('../hosts/exec')
const { createCollection } = require('./collection')
const accounts = require('./accounts')
const tickets = require('./tickets')
const { nameFor } = require('./instance-names')
const { dataDir } = require('./paths')
const outbound = require('./outbound')

const EVERY_MS = 60 * 1000
const MIN = 60 * 1000
const CPU_PERCENT = 90
const DISK_PERCENT = 90
const LOW_RAM_SHARE = 0.1
const LOW_RAM_BYTES = 300 * 1024 * 1024

let state = createCollection('watch-state.json')
let lastCpu = null
// Test seam: forget everything.
function _reset () {
  state = createCollection('watch-state.json')
  for (const [key] of state.entries()) state.remove(key)
  lastCpu = null
}

function who (deviceId) {
  const record = persistedStore.get(deviceId)
  const email = accounts.findByDevice(deviceId)?.email
  const server = record ? nameFor(record.uuid) || record.uuid.slice(0, 8) : null
  return [email, server, `device ${String(deviceId).slice(0, 12)}`].filter(Boolean).join(' · ')
}

// ── this machine ───────────────────────────────────────────────────────
function cpuTimes () {
  return os.cpus().reduce((sum, c) => {
    const total = Object.values(c.times).reduce((a, b) => a + b, 0)
    return { idle: sum.idle + c.times.idle, total: sum.total + total }
  }, { idle: 0, total: 0 })
}

// MemAvailable counts cache that can be given back; os.freemem() does not.
function availableBytes () {
  try {
    return Number(/MemAvailable:\s+(\d+)/.exec(fs.readFileSync('/proc/meminfo', 'utf8'))[1]) * 1024
  } catch { return os.freemem() }
}

function readMachine () {
  const now = cpuTimes()
  const before = lastCpu
  lastCpu = now
  const cpu = before && now.total > before.total ? 100 * (1 - (now.idle - before.idle) / (now.total - before.total)) : null
  let disk = null
  try { const s = fs.statfsSync(dataDir()); disk = 100 * (1 - s.bavail / s.blocks) } catch { /* not supported here */ }
  return { cpu, disk, ramAvailable: availableBytes(), ramTotal: os.totalmem() }
}

// ── saved servers ──────────────────────────────────────────────────────
function answersSsh (port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    const done = (ok) => { socket.destroy(); resolve(ok) }
    socket.setTimeout(5000, () => done(false))
    socket.once('data', (d) => done(d.toString().startsWith('SSH-')))
    socket.once('error', () => done(false))
    socket.once('close', () => done(false))
  })
}

// 'ok', 'down', 'unhealthy' or 'unreachable' (its machine does not answer).
async function probeServer (record) {
  const host = require('../hosts/placement').hostForRecord(record)
  return hostExec.runOn(host, async () => {
    const { containerState } = require('../podman-client')
    let container
    try { container = await containerState(`lab-${record.uuid}`) } catch { return 'unreachable' }
    if (container !== 'running') return 'down'
    const remote = await hostExec.probeLocalPort(record.sshPort)
    const healthy = remote === null ? await answersSsh(record.sshPort) : remote
    return healthy ? 'ok' : 'unhealthy'
  })
}

// ── things that are wrong for as long as they are true ────────────────
async function conditions (deps) {
  const found = []
  const add = (key, title, message, after = 0) => found.push({ key, title, message, after })

  const m = deps.machine()
  if (m.ramAvailable < Math.max(m.ramTotal * LOW_RAM_SHARE, LOW_RAM_BYTES)) {
    add('ram', 'Memory is running out', `Only ${Math.round(m.ramAvailable / 1048576)} MB of ${Math.round(m.ramTotal / 1048576)} MB is available on the master.`, 3 * MIN)
  }
  if (m.cpu !== null && m.cpu >= CPU_PERCENT) add('cpu', 'CPU is maxed out', `The master has been at ${CPU_PERCENT}% CPU or more for over 3 minutes.`, 3 * MIN)
  if (m.disk !== null && m.disk >= DISK_PERCENT) add('disk', 'Disk is nearly full', `The master's disk is ${Math.round(m.disk)}% full.`)

  for (const record of persistedStore.all()) {
    if (record.state === 'reclaim_grace') {
      add(`delete-${record.uuid}`, 'A server is waiting to be deleted', `${who(record.deviceId)}\nThe plan is not active.`)
      continue
    }
    if (record.state !== 'running' || record.awaitingImport) continue
    let health = 'unreachable'
    try { health = await deps.probe(record) } catch (err) { console.error(`Watch: could not check ${record.uuid}:`, err.message) }
    if (health === 'ok') continue
    const text = { down: 'is down', unhealthy: 'is not answering', unreachable: 'cannot be reached' }[health]
    // Two minutes, so a restart or restore in progress stays quiet.
    add(`server-${record.uuid}`, `A customer server ${text}`, who(record.deviceId), 2 * MIN)
  }
  return found
}

// ── things that happen once ────────────────────────────────────────────
function planNews (before, plan) {
  const s = plan.subscriptionState
  if (before === null) return plan.active ? (plan.kind === 'subscription' ? 'New subscription 🎉' : 'New Pro purchase 🎉') : null
  if (s === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD') return 'A payment failed'
  if (s === 'SUBSCRIPTION_STATE_ON_HOLD') return 'A plan is on hold after failed payment'
  if (s === 'SUBSCRIPTION_STATE_CANCELED') return 'A subscription was cancelled'
  if (!plan.active) return 'A plan ended or was refunded'
  return 'A plan is active again'
}

function events () {
  const found = []
  // The first run only takes note of what already exists.
  const seeded = !!state.get('seeded')

  const plans = verifiedEntitlements.all()
  for (const plan of plans) {
    if (plan.debug) continue
    const key = `plan-${plan.deviceId}`
    const value = `${plan.subscriptionState || ''}|${!!plan.active}`
    const before = state.get(key)
    if (before && before.value === value) continue
    state.set(key, { value })
    if (!seeded) continue
    // A record that only now gained its state, and is fine, is not news.
    if (before && before.value === `|${!!plan.active}` && plan.subscriptionState === 'SUBSCRIPTION_STATE_ACTIVE') continue
    // A purchase restored on a new phone or reinstall is not a new sale.
    if (!before && plan.purchaseToken && plans.some(p => p.deviceId !== plan.deviceId && p.purchaseToken === plan.purchaseToken)) continue
    const title = planNews(before ? before.value : null, plan)
    if (title) found.push({ title, message: who(plan.deviceId) })
  }

  for (const t of tickets.all('open')) {
    const last = t.messages[t.messages.length - 1]
    if (!last || last.from !== 'user') continue
    const key = `ticket-${t.ticketId}`
    if (state.get(key)?.value === t.messages.length) continue
    state.set(key, { value: t.messages.length })
    if (seeded) found.push({ title: 'A support message is waiting', message: t.subject })
  }

  if (!seeded) state.set('seeded', { value: true })
  return found
}

const DEFAULTS = { machine: readMachine, probe: probeServer, send: (note) => outbound.alert(note) }

async function check (now = Date.now(), deps = {}) {
  const d = { ...DEFAULTS, ...deps }
  const lines = events().map(e => `🔔 ${e.title}\n${e.message}`)

  const current = await conditions(d)
  const keys = new Set()
  for (const c of current) {
    const key = `now-${c.key}`
    keys.add(key)
    const seen = state.get(key) || { since: now, told: false }
    if (!seen.told && now - seen.since >= c.after) {
      seen.told = true
      lines.push(`🔴 ${c.title}\n${c.message}`)
    }
    state.set(key, { ...seen, title: c.title, message: c.message })
  }
  for (const [key, seen] of state.entries()) {
    if (!key.startsWith('now-') || keys.has(key)) continue
    if (seen.told) lines.push(`🟢 Over: ${seen.title}\n${seen.message}`)
    state.remove(key)
  }

  // One message per run, so a bad minute cannot flood the chat.
  if (lines.length) await d.send({ title: 'ServerKit Labs', message: lines.join('\n\n'), level: 'warning' })
  return lines
}

function start () {
  let busy = false
  setInterval(() => {
    if (busy) return
    busy = true
    check().catch(err => console.error('Watch failed:', err.message)).finally(() => { busy = false })
  }, EVERY_MS).unref()
}

module.exports = { check, start, _reset }
