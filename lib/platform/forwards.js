'use strict'

const crypto = require('crypto')
const { createCollection } = require('./collection')

// Port forwards (U6): the user picks the INTERNAL port inside their server,
// the platform assigns the EXTERNAL one. Same external number is never
// handed to two servers, for either protocol (so UDP later keeps the same
// numbers).
//
// IMPORTANT: this module only manages the records. A forward is
// status 'draft' until a host-side forwarding layer exists and the admin
// turns settings.portForwardingEnforced on. Nothing here opens a port.

let forwards = createCollection('forwards.json')
let approvals = createCollection('udp-approvals.json')

function _reset () { forwards = createCollection('forwards.json'); approvals = createCollection('udp-approvals.json') }

// 22 is the SSH gateway's job; the rest are ports a server should never be
// reachable on from the internet by default.
const BLOCKED_INTERNAL = new Set([22, 25, 465, 587, 445, 139, 23])

function list (uuid) { return forwards.filter(f => f.uuid === uuid).sort((a, b) => a.createdAt - b.createdAt) }
function listAll () { return forwards.all() }
function get (forwardId) { return forwards.get(forwardId) }

function allocateExternal (range, taken, rand = crypto.randomInt) {
  const [start, end] = range
  const size = end - start + 1
  if (size <= 0) throw new Error('Port range is not configured')
  const startAt = rand(size)
  for (let i = 0; i < size; i++) {
    const port = start + ((startAt + i) % size)
    if (!taken.has(port)) return port
  }
  throw new Error('No external ports are free right now')
}

function add (uuid, { internalPort, protocol = 'tcp' }, { plan, range, rand }) {
  const port = Number(internalPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Internal port must be between 1 and 65535')
  if (BLOCKED_INTERNAL.has(port)) throw new Error(`Port ${port} cannot be forwarded`)
  if (!['tcp', 'udp'].includes(protocol)) throw new Error('Protocol must be tcp or udp')
  if (protocol === 'udp' && !isUdpApproved(uuid)) throw new Error('UDP forwarding needs approval first. Request it with a short description of what you will run.')
  if (!plan || plan.maxPorts <= 0) throw new Error('This plan does not include port forwarding')

  const mine = list(uuid)
  if (mine.length >= plan.maxPorts) throw new Error(`Your plan allows ${plan.maxPorts} forwarded ports`)
  if (mine.some(f => f.internalPort === port && f.protocol === protocol)) throw new Error('That internal port is already forwarded')

  const taken = new Set(forwards.all().map(f => f.externalPort))
  const rec = {
    forwardId: crypto.randomUUID(), uuid, protocol, internalPort: port,
    externalPort: allocateExternal(range, taken, rand),
    enabled: false, // off until the user turns it on
    createdAt: Date.now()
  }
  return forwards.set(rec.forwardId, rec)
}

function setEnabled (uuid, forwardId, enabled) {
  const f = forwards.get(forwardId)
  if (!f || f.uuid !== uuid) return null
  f.enabled = !!enabled
  return forwards.set(forwardId, f)
}

function remove (uuid, forwardId) {
  const f = forwards.get(forwardId)
  if (!f || f.uuid !== uuid) return false
  return forwards.remove(forwardId)
}

function removeAllFor (uuid) {
  for (const f of list(uuid)) forwards.remove(f.forwardId)
  approvals.remove(uuid)
}

// 'draft' until the host layer is switched on; then 'active' only when the
// user has enabled the forward.
function statusOf (f, enforced) {
  if (!enforced) return 'draft'
  return f.enabled ? 'active' : 'off'
}

// ── UDP approval queue (phase 2: UDP is on request) ────────────────────

function isUdpApproved (uuid) { const a = approvals.get(uuid); return !!a && a.status === 'approved' }
function getApproval (uuid) { return approvals.get(uuid) }
function listApprovals (status = null) { return approvals.filter(a => !status || a.status === status) }

function requestUdp (uuid, accountId, useCase) {
  const text = String(useCase || '').trim()
  if (text.length < 10 || text.length > 500) throw new Error('Describe what you will run (10-500 characters)')
  const existing = approvals.get(uuid)
  if (existing && existing.status === 'approved') throw new Error('UDP is already approved for this server')
  if (existing && existing.status === 'requested') throw new Error('A request is already waiting for review')
  return approvals.set(uuid, { uuid, accountId, status: 'requested', useCase: text, requestedAt: Date.now(), decidedAt: null, decidedBy: null, note: null })
}

function decideUdp (uuid, decision, adminId, note = null) {
  const a = approvals.get(uuid)
  if (!a || a.status !== 'requested') throw new Error('No pending request for that server')
  if (!['approved', 'denied'].includes(decision)) throw new Error('Decision must be approved or denied')
  return approvals.set(uuid, { ...a, status: decision, decidedAt: Date.now(), decidedBy: adminId, note })
}

// Admin can pull approval back; existing UDP forwards are removed.
function revokeUdp (uuid, adminId, note = null) {
  const a = approvals.get(uuid)
  if (!a) return null
  for (const f of list(uuid).filter(x => x.protocol === 'udp')) forwards.remove(f.forwardId)
  return approvals.set(uuid, { ...a, status: 'denied', decidedAt: Date.now(), decidedBy: adminId, note })
}

module.exports = {
  _reset, list, listAll, get, add, setEnabled, remove, removeAllFor, statusOf, allocateExternal,
  isUdpApproved, getApproval, listApprovals, requestUdp, decideUdp, revokeUdp, BLOCKED_INTERNAL
}
