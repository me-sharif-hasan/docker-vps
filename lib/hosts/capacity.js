'use strict'

// Whether a machine can hold a server of a given size. CPU is a ceiling per
// server, so it only has to fit the machine. RAM is also a ceiling, not a
// reservation, so the machine may promise more than it has, up to
// settings.ramOversell times.

const os = require('os')
const { settings } = require('../../settings')

const MB = 1024 * 1024

const sizeOf = (host) => host.local || host.hostId === 'local'
  ? { cpus: os.cpus().length, memoryMb: Math.floor(os.totalmem() / MB) }
  : { cpus: host.cpuCount || 0, memoryMb: host.memTotalMb || 0 }

const sellableMb = (host) => Math.floor(sizeOf(host).memoryMb * settings.ramOversell)

// `need` is { cpuCores, memoryMb }. A machine whose size is not known yet does
// not count as fitting: selling on a guess is how a paid server fails.
function fits (host, need, promisedMb = 0) {
  const size = sizeOf(host)
  return size.cpus >= Math.ceil(need.cpuCores) && promisedMb + need.memoryMb <= sellableMb(host)
}

module.exports = { fits, sizeOf, sellableMb }
