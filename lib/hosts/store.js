'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { createCollection } = require('../platform/collection')
const { dataDir } = require('../platform/paths')
const { PORT_RANGE_START, PORT_RANGE_END } = require('../constants')

// Extra machines that run lab containers. The master (this machine) is NOT a
// record here; it is the implicit host 'local' (see exec.js).

const hosts = createCollection('hosts.json')

const ADDRESS_RE = /^(?!-)[A-Za-z0-9][A-Za-z0-9.-]{0,251}[A-Za-z0-9]$|^[0-9a-fA-F:]{2,45}$/
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/
const SLAVE_BLOCK = 1000 // ports per host
const SLAVE_PORT_BASE = PORT_RANGE_END + 1
const FIRST_TUNNEL_OCTET = 10

function fail (message) { const e = new Error(message); e.statusCode = 400; return e }

function validateConnection ({ address, sshUser, sshPort, sshKeyPath }) {
  if (typeof address !== 'string' || !ADDRESS_RE.test(address)) throw fail('The address must be an IP address or host name')
  if (typeof sshUser !== 'string' || !USER_RE.test(sshUser)) throw fail('The SSH user is not valid')
  const port = sshPort === undefined || sshPort === null || sshPort === '' ? 22 : Number(sshPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail('The SSH port must be between 1 and 65535')
  if (typeof sshKeyPath !== 'string' || !path.isAbsolute(sshKeyPath) || /[\0\n\r]/.test(sshKeyPath)) throw fail('The key file must be an absolute path')
  let st
  try { st = fs.statSync(sshKeyPath) } catch { throw fail('The key file does not exist on the master') }
  if (!st.isFile()) throw fail('The key path is not a file')
  // Windows has no group/other permission bits (development machines only).
  if (process.platform !== 'win32' && st.mode & 0o077) throw fail('The key file must not be readable by group or others (chmod 600)')
  return { address, sshUser, sshPort: port, sshKeyPath }
}

function validateCapacity (n) {
  const v = Number(n)
  // Each host owns SLAVE_BLOCK public ports, one per server.
  if (!Number.isInteger(v) || v < 1 || v > SLAVE_BLOCK) throw fail(`The maximum number of servers must be a whole number from 1 to ${SLAVE_BLOCK}`)
  return v
}

function nextPortRange () {
  const used = hosts.all().map(h => h.portStart).sort((a, b) => a - b)
  let start = SLAVE_PORT_BASE
  while (used.includes(start)) start += SLAVE_BLOCK
  if (start + SLAVE_BLOCK - 1 > 65000) throw fail('No port ranges left')
  return { portStart: start, portEnd: start + SLAVE_BLOCK - 1 }
}

function nextTunnelIp (prefix) {
  const used = new Set(hosts.all().map(h => h.tunnelIp))
  for (let n = FIRST_TUNNEL_OCTET; n < 250; n++) {
    const ip = `${prefix}${n}`
    if (!used.has(ip)) return ip
  }
  throw fail('No tunnel addresses left')
}

function add ({ name, address, sshUser, sshPort, sshKeyPath, maxHosts, quota = true, diskGb }, tunnelPrefix = '10.200.0.') {
  const conn = validateConnection({ address, sshUser, sshPort, sshKeyPath })
  const cleanName = String(name || address).trim().slice(0, 60)
  if (!cleanName) throw fail('A name is required')
  if (hosts.find(h => h.address === conn.address && h.sshPort === conn.sshPort)) throw fail('That host is already added')
  const disk = diskGb === undefined || diskGb === null || diskGb === '' ? null : Number(diskGb)
  if (disk !== null && (!Number.isInteger(disk) || disk < 10 || disk > 100000)) throw fail('The lab disk size must be a whole number of GB, 10 or more, or empty for automatic')
  const hostId = `h-${crypto.randomBytes(4).toString('hex')}`
  const dir = path.join(dataDir(), 'hosts')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const record = {
    hostId, name: cleanName, ...conn,
    knownHostsFile: path.join(dir, `${hostId}.known_hosts`),
    hostKeyFingerprint: null, trusted: false,
    maxHosts: validateCapacity(maxHosts),
    enabled: false, // never receives servers until setup passed and an admin enabled it
    state: 'new',
    tunnelIp: nextTunnelIp(tunnelPrefix), ...nextPortRange(),
    quota: quota !== false,
    diskGb: disk,
    createdAt: Date.now(), lastSetup: null, health: null
  }
  return hosts.set(hostId, record)
}

function update (hostId, patch) {
  const h = hosts.get(hostId)
  if (!h) throw Object.assign(new Error('Host not found'), { statusCode: 404 })
  const next = { ...h }
  if (patch.name !== undefined) next.name = String(patch.name).trim().slice(0, 60) || h.name
  if (patch.maxHosts !== undefined) next.maxHosts = validateCapacity(patch.maxHosts)
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') throw fail('enabled must be true or false')
    if (patch.enabled && h.state !== 'ready') throw fail('Run Setup Hosting successfully before enabling this host')
    next.enabled = patch.enabled
  }
  if (patch.quota !== undefined) next.quota = patch.quota === true
  // Only the key file can change. A different address, user or port is a
  // different trust decision: add it as a new host instead.
  if (patch.sshKeyPath !== undefined) {
    Object.assign(next, validateConnection({ address: h.address, sshUser: h.sshUser, sshPort: h.sshPort, sshKeyPath: patch.sshKeyPath }))
  }
  return hosts.set(hostId, next)
}

function patchInternal (hostId, patch) {
  const h = hosts.get(hostId)
  return h ? hosts.set(hostId, { ...h, ...patch }) : null
}

function remove (hostId) {
  const h = hosts.get(hostId)
  if (!h) return false
  hosts.remove(hostId)
  try { fs.rmSync(h.knownHostsFile, { force: true }) } catch { /* ignore */ }
  return true
}

// What the API returns: never the key path contents, and the key path itself
// is only shown to admins (this view is admin-only).
function publicView (h) {
  const { knownHostsFile, ...rest } = h
  return rest
}

module.exports = {
  all: () => hosts.all(), get: (id) => hosts.get(id), add, update, patchInternal, remove, publicView,
  validateConnection, validateCapacity, ADDRESS_RE, USER_RE, SLAVE_BLOCK,
  _reset () { for (const h of hosts.all()) hosts.remove(h.hostId) },
  masterRange: { portStart: PORT_RANGE_START, portEnd: PORT_RANGE_END }
}
