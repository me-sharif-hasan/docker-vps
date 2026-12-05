'use strict'

const { podman } = require('../podman-client')
const hostExec = require('../hosts/exec')
const placement = require('../hosts/placement')
const { sessions } = require('../session-store')
const persistedStore = require('../persisted-lab-store')
const { parseBytesStr } = require('../container-stats')
const { MB } = require('../constants')

// Live usage of ONE server, for its owner's panel. Reading stats costs a
// process on the host, so answers are shared for a few seconds: several open
// tabs never multiply the work.

const CACHE_MS = 4000
const cache = new Map() // uuid -> { at, promise }

const percent = (v) => {
  const n = parseFloat(String(v ?? '').replace('%', ''))
  return Number.isFinite(n) ? n : 0
}

const pair = (v) => String(v || '0B / 0B').split('/')

function parseStats (stats, { cpuCores = 1 } = {}) {
  const [memUsed, memLimit] = pair(stats.mem_usage)
  const [netIn, netOut] = pair(stats.net_io)
  const cores = Number(cpuCores) > 0 ? Number(cpuCores) : 1
  return {
    // Share of the CPU this server is allowed to use, not of one core.
    cpuPercent: Math.round(Math.min(100, Math.max(0, percent(stats.cpu_percent) / cores)) * 10) / 10,
    memUsedMb: Math.round(parseBytesStr(memUsed) / MB),
    memLimitMb: Math.round(parseBytesStr(memLimit || '0B') / MB),
    netInBytes: Math.round(parseBytesStr(netIn)),
    netOutBytes: Math.round(parseBytesStr(netOut)),
    processes: Number(stats.pids) || 0
  }
}

async function readFromHost (uuid, record) {
  const host = placement.hostForRecord(record)
  const { stdout } = await hostExec.runOn(host, () => podman(['stats', '--no-stream', '--format', 'json', `lab-${uuid}`]))
  const stats = JSON.parse(stdout)[0]
  if (!stats) throw new Error('no stats')
  return stats
}

// server: the panel view of a server the caller already proved they own.
async function usageFor (server, { read = readFromHost, now = Date.now } = {}) {
  if (server.status !== 'running') return { running: false }
  const hit = cache.get(server.uuid)
  if (hit && now() - hit.at < CACHE_MS) return hit.promise
  const record = persistedStore.findByUuid(server.uuid) || sessions.get(server.uuid)
  const at = now()
  const promise = Promise.resolve()
    .then(() => read(server.uuid, record))
    .then(stats => ({ running: true, at, ...parseStats(stats, server.limits) }))
  cache.set(server.uuid, { at, promise })
  promise.catch(() => cache.delete(server.uuid))
  for (const [uuid, entry] of cache) if (at - entry.at > 60 * 1000) cache.delete(uuid)
  return promise
}

function _reset () { cache.clear() }

module.exports = { usageFor, parseStats, _reset }
