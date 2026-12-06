'use strict'

const { MB, CONTAINER_MEMORY_LIMIT, CONTAINER_CPU_QUOTA, CONTAINER_CPU_PERIOD, CONTAINER_DISK_LIMIT } = require('./constants')
const instanceNames = require('./platform/instance-names')

// What the user panel may show about a device's servers. Every record is
// built field by field here, never spread from the internal session or
// persisted-lab record, so SSH private keys, container ids and quota
// project ids cannot leak into a panel response.
//
// Wording: user-facing text says "server" and never names the runtime.

function limits () {
  return {
    memoryMb: Math.round(CONTAINER_MEMORY_LIMIT / MB),
    cpuCores: CONTAINER_CPU_QUOTA / CONTAINER_CPU_PERIOD,
    disk: CONTAINER_DISK_LIMIT.replace(/g$/i, ' GB')
  }
}

const sitesDomain = () => require('../settings').settings.sitesDomain || ''

function shape ({ uuid, name, kind, status, sshPort, createdAt, expiresAt, limits: own, lastBackupAt, lastBackupError }, host, now) {
  return {
    uuid,
    name: name ?? null,
    // https address of the server's own port 443, once the platform has a sites domain
    subdomain: name && sitesDomain() ? `${name}.${sitesDomain()}` : null,
    // 'lab' = free temporary server (timer), 'server' = always-on saved server.
    kind,
    status,
    host,
    sshPort,
    user: 'labuser',
    createdAt: createdAt ?? null,
    expiresAt: expiresAt ?? null,
    timeRemainingSeconds: expiresAt == null ? null : Math.max(0, Math.floor((expiresAt - now) / 1000)),
    // What this server was actually created with (recorded at creation);
    // older servers fall back to the built-in limits.
    limits: own || limits(),
    lastBackupAt: lastBackupAt ?? null,
    lastBackupError: lastBackupError ?? null
  }
}

// deps injected so tests do not need the live stores.
function listServersForDevice (deviceId, { sessions, persistedStore, host, now = Date.now(), nameOf = instanceNames.nameFor }) {
  const servers = []

  const persisted = persistedStore.get(deviceId)
  if (persisted && persisted.state !== 'deleted') {
    servers.push(shape({
      uuid: persisted.uuid,
      name: nameOf(persisted.uuid),
      kind: 'server',
      status: persisted.state === 'running' ? 'running' : persisted.state,
      sshPort: persisted.sshPort,
      createdAt: persisted.createdAt,
      expiresAt: null,
      limits: persisted.limits,
      lastBackupAt: persisted.lastBackupAt,
      lastBackupError: persisted.lastBackupError
    }, host, now))
  }

  for (const session of sessions.values()) {
    if (session.deviceId !== deviceId) continue
    servers.push(shape({
      uuid: session.uuid,
      kind: 'lab',
      status: session.expiresAt > now ? 'running' : 'expired',
      sshPort: session.sshPort,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt
    }, host, now))
  }

  return servers
}

// True only when this uuid belongs to this device. Used for the pairing
// code request and for every panel action on a uuid.
function deviceOwnsUuid (deviceId, uuid, deps) {
  if (!deviceId || !uuid) return false
  return listServersForDevice(deviceId, deps).some(s => s.uuid === uuid)
}

module.exports = { listServersForDevice, deviceOwnsUuid }
