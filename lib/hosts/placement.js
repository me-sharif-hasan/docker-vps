'use strict'

const { settings } = require('../../settings')
const { sessions } = require('../session-store')
const persistedStore = require('../persisted-lab-store')
const hostsStore = require('./store')
const capacity = require('./capacity')
const { LOCAL } = require('./exec')
const { MAX_CONCURRENT, CONTAINER_MEMORY_LIMIT } = require('../constants')

// Which machine hosts a new server, and which machine an existing one lives on.

const HEALTH_FRESH_MS = 10 * 60 * 1000
const DEFAULT_MB = CONTAINER_MEMORY_LIMIT / (1024 * 1024)
const NO_ROOM = 'Maximum concurrent capacity reached: no machine has room for this server'

const idOf = (record) => (record && record.hostId) || 'local'

// The host an EXISTING session or saved server lives on. A record that names a
// host we no longer know about must never fall back to the master: running
// `podman rm` on the wrong machine is worse than failing.
function hostForRecord (record) {
  const id = idOf(record)
  if (id === 'local') return LOCAL
  const host = hostsStore.get(id)
  if (!host) throw new Error('The machine this server runs on is not available. Contact support.')
  return host
}

// Master first, then every registered slave that finished setup (disabled ones
// still serve their existing servers, they just receive no new ones).
// The address users connect to for a server on this host. The master keeps the
// configured HOST_IP exactly as before; an extra host is reached through the IP
// Proxy, so it reports the proxy's public address (HOST_IP if none is set).
function publicIpFor (hostId) {
  const fallback = process.env.HOST_IP || '127.0.0.1'
  if (!hostId || hostId === 'local') return fallback
  return (settings.oracle && settings.oracle.publicIp) || fallback
}

function publicIpForUuid (uuid) {
  const s = sessions.get(uuid)
  const rec = s || persistedStore.findByUuid(uuid)
  return publicIpFor(rec && rec.hostId)
}

// Address a NEW free lab must send its outgoing traffic from, or null.
// Only in "proxy for free labs only" mode, and only on an extra host.
function outboundBindFor (host) {
  if (!host || host.local || host.hostId === 'local') return null
  return settings.proxyMode === 'free' ? host.tunnelIp : null
}

function allHosts () {
  return [LOCAL, ...hostsStore.all().filter(h => h.state === 'ready')]
}

// Servers being created right now: not in any store yet, but they take a slot.
const pending = new Map() // hostId -> count
const pendingMb = new Map() // hostId -> RAM of those servers
function reserve (host, need = null) {
  const id = host.hostId
  const mb = need ? need.memoryMb : 0
  pending.set(id, (pending.get(id) || 0) + 1)
  pendingMb.set(id, (pendingMb.get(id) || 0) + mb)
  return () => {
    pending.set(id, pending.get(id) - 1)
    pendingMb.set(id, pendingMb.get(id) - mb)
  }
}

// RAM already promised to saved servers on a machine. One made before sizes
// were recorded counts as the built-in limit.
function promisedMb (hostId) {
  let mb = pendingMb.get(hostId) || 0
  for (const r of persistedStore.all()) if (r.state !== 'deleted' && idOf(r) === hostId) mb += (r.limits && r.limits.memoryMb) || DEFAULT_MB
  return mb
}

// Temporary labs on the master are capped at MAX_CONCURRENT unless the admin
// set a master capacity (which then is the only limit, with hosts switched on).
function masterLabsFull () {
  if (settings.hostsEnabled && settings.masterCapacity != null) return false
  return [...sessions.values()].filter(s => idOf(s) === 'local').length >= MAX_CONCURRENT
}

function loadOf (hostId) {
  let n = pending.get(hostId) || 0
  for (const s of sessions.values()) if (idOf(s) === hostId) n++
  for (const r of persistedStore.all()) if (r.state !== 'deleted' && idOf(r) === hostId) n++
  return n
}

function isUp (host, now) {
  const h = host.health
  if (!h || !h.at) return true // never checked: do not exclude on no evidence
  if (now - h.at > HEALTH_FRESH_MS) return true // stale result: the next check decides
  return h.status !== 'red'
}

function candidates (now = Date.now()) {
  const list = [{ host: LOCAL, cap: settings.masterCapacity ?? null, load: loadOf('local') }]
  for (const h of hostsStore.all()) {
    if (!h.enabled || h.state !== 'ready' || !isUp(h, now)) continue
    list.push({ host: h, cap: h.maxHosts, load: loadOf(h.hostId) })
  }
  return list
}

// New servers (free labs and saved servers alike) go to the host with the
// fewest servers that still has room. Ties go to the master, which keeps
// today's behaviour while nothing else is registered.
// `need` ({ cpuCores, memoryMb }) is given for a sized server: only machines
// that can hold it are considered.
function pickHost (now = Date.now(), { lab = false, need = null } = {}) {
  const sized = (host) => !need || capacity.fits(host, need, promisedMb(host.hostId))
  if (!settings.hostsEnabled) {
    if (!sized(LOCAL)) throw new Error(NO_ROOM)
    return LOCAL
  }
  const room = candidates(now)
    .filter(c => sized(c.host))
    .filter(c => c.cap == null || c.load < c.cap)
    .filter(c => !(lab && c.host === LOCAL && masterLabsFull()))
  if (room.length === 0) throw new Error(need ? NO_ROOM : 'Maximum concurrent sessions reached. Try again later.')
  room.sort((a, b) => a.load - b.load) // stable: master is first
  return room[0].host
}

// How many more servers of this size the machines could take right now.
function freeSlots (need) {
  const hosts = settings.hostsEnabled ? candidates() : [{ host: LOCAL, cap: null, load: loadOf('local') }]
  return hosts.reduce((sum, { host, cap, load }) => {
    if (!capacity.fits(host, need)) return sum
    const byRam = Math.floor((capacity.sellableMb(host) - promisedMb(host.hostId)) / need.memoryMb)
    return sum + Math.max(0, Math.min(byRam, cap == null ? Infinity : cap - load))
  }, 0)
}

// Could any machine that takes new servers ever hold it, were it empty?
function anyHostFits (need) {
  const hosts = settings.hostsEnabled ? candidates().map(c => c.host) : [LOCAL]
  return hosts.some(h => capacity.fits(h, need))
}

function portRangeFor (host) {
  if (!host || host.local || host.hostId === 'local') return hostsStore.masterRange
  return { portStart: host.portStart, portEnd: host.portEnd }
}

module.exports = { freeSlots, anyHostFits, promisedMb, reserve, masterLabsFull, publicIpFor, publicIpForUuid, outboundBindFor, hostForRecord, allHosts, loadOf, candidates, pickHost, portRangeFor, idOf, HEALTH_FRESH_MS }
