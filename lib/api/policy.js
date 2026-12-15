'use strict'

const { createCollection } = require('../platform/collection')

// Pricing and limits for on-premise API clients (the credit-based product).
//
// PRICING MODEL. An operator states what one reference VPS costs per month
// (for example 5 USD for 2 vCPU, 4 GB RAM and 70 GB disk). The price is split
// between the three resources by percentage, so a VM of x vCPU, y GB and z GB
// disk costs, per second:
//
//   base   = price / (hoursPerMonth * 3600)
//            * ( cpuShare  * x / refVcpu
//              + ramShare  * y / refRamGb
//              + diskShare * z / refDiskGb )
//   charge = base * (1 + marginPct / 100)
//
// The charge is turned into credits with moneyPerCredit (one credit is a fixed
// amount of money, so changing the margin really changes what clients pay).
//
// Prices change, so every change is stored as a numbered version, and a VM
// keeps a snapshot of the exact figures it is charged under (see vms.js): a
// later change never rewrites what was already agreed or already used.

const MICRO = 1_000_000

const DEFAULTS = {
  currency: 'USD',
  referencePrice: 5, // per month, for the reference VPS below
  referenceVcpu: 2,
  referenceRamGb: 4,
  referenceDiskGb: 70,
  cpuSharePct: 40, // how the reference price is split; must add up to 100
  ramSharePct: 40,
  diskSharePct: 20,
  hoursPerMonth: 720,
  marginPct: 20,
  moneyPerCredit: 0.006944, // 5 / 720: one credit is about an hour of the reference VPS at cost
  minMemoryMb: 512,
  maxMemoryMb: 8192,
  minCpuCores: 0.5,
  maxCpuCores: 4,
  minDiskGb: 5,
  maxDiskGb: 100,
  maxVmsPerClient: 10,
  minRunwayMinutes: 10, // a VM is refused unless the balance covers this much running time
  backupRetention: 1
}

// [min, max] for every number an admin can set.
const RANGES = {
  referencePrice: [0.01, 1_000_000], referenceVcpu: [0.1, 256], referenceRamGb: [0.1, 4096], referenceDiskGb: [1, 100_000],
  cpuSharePct: [0, 100], ramSharePct: [0, 100], diskSharePct: [0, 100],
  hoursPerMonth: [1, 744], marginPct: [0, 1000], moneyPerCredit: [0.000001, 1_000_000],
  minMemoryMb: [64, 65536], maxMemoryMb: [64, 65536], minCpuCores: [0.1, 64], maxCpuCores: [0.1, 64],
  minDiskGb: [1, 4096], maxDiskGb: [1, 4096], maxVmsPerClient: [1, 1000], minRunwayMinutes: [0, 1440], backupRetention: [0, 50]
}

let versions = createCollection('api-policy.json') // 'v1', 'v2', ... -> { version, at, by, params }
function _reset () { versions = createCollection('api-policy.json') }

const latest = () => versions.all().sort((a, b) => b.version - a.version)[0] || null

// The pricing in force right now (defaults until an admin saves one).
function current () {
  const v = latest()
  return v ? { version: v.version, ...v.params } : { version: 0, ...DEFAULTS }
}

function validate (input, base = DEFAULTS) {
  const out = { ...base }
  for (const [key, [min, max]] of Object.entries(RANGES)) {
    if (!(key in input)) continue
    const n = Number(input[key])
    if (input[key] === '' || input[key] === null || !Number.isFinite(n) || n < min || n > max) throw new Error(`${key} must be a number from ${min} to ${max}`)
    out[key] = n
  }
  if ('currency' in input) {
    if (!/^[A-Z]{3}$/.test(String(input.currency))) throw new Error('currency must be a 3-letter code such as USD')
    out.currency = input.currency
  }
  if (Math.abs(out.cpuSharePct + out.ramSharePct + out.diskSharePct - 100) > 0.001) throw new Error('cpuSharePct, ramSharePct and diskSharePct must add up to 100')
  for (const [lo, hi, what] of [['minMemoryMb', 'maxMemoryMb', 'memory'], ['minCpuCores', 'maxCpuCores', 'CPU'], ['minDiskGb', 'maxDiskGb', 'disk']]) {
    if (out[lo] > out[hi]) throw new Error(`The minimum ${what} cannot be above the maximum`)
  }
  for (const key of ['hoursPerMonth']) out[key] = Math.round(out[key])
  out.maxVmsPerClient = Math.round(out.maxVmsPerClient)
  return out
}

// Saves a new version when anything actually changed.
function save (input, by) {
  const now = current()
  const { version, ...old } = now
  const params = validate(input, old)
  if (JSON.stringify(params) === JSON.stringify(old) && version > 0) return now
  const next = { version: version + 1, at: Date.now(), by: by || null, params }
  versions.set(`v${next.version}`, next)
  return { version: next.version, ...params }
}

const history = (limit = 50) => versions.all().sort((a, b) => b.version - a.version).slice(0, limit)

// What a client may use: the global pricing with the client's own overrides.
function effective (client) {
  const base = current()
  if (!client || !client.policy || !Object.keys(client.policy).length) return base
  const { version, ...params } = base
  return { version, ...validate(client.policy, params) }
}

// Cost of a VM of this size per second, itemised. rateMicroPerHour is what the
// meter charges (whole micro-credits per hour, never below 1).
function quote (policy, { memoryMb, cpuCores, diskGb }) {
  const p = policy
  const ramGb = memoryMb / 1024
  const perSecond = p.referencePrice / (p.hoursPerMonth * 3600)
  const parts = {
    cpu: perSecond * (p.cpuSharePct / 100) * (cpuCores / p.referenceVcpu),
    ram: perSecond * (p.ramSharePct / 100) * (ramGb / p.referenceRamGb),
    disk: perSecond * (p.diskSharePct / 100) * (diskGb / p.referenceDiskGb)
  }
  const base = parts.cpu + parts.ram + parts.disk
  const margin = base * (p.marginPct / 100)
  const total = base + margin
  const creditsPerSecond = total / p.moneyPerCredit
  return {
    version: p.version,
    currency: p.currency,
    moneyPerSecond: { cpu: parts.cpu, ram: parts.ram, disk: parts.disk, base, margin, total },
    creditsPerSecond,
    creditsPerHour: creditsPerSecond * 3600,
    rateMicroPerHour: Math.max(1, Math.round(creditsPerSecond * 3600 * MICRO))
  }
}

// Whether a requested size is inside the allowed range; throws a clear message.
function checkSpec (policy, { memoryMb, cpuCores, diskGb }) {
  const bad = (what, min, max, unit) => { throw Object.assign(new Error(`${what} must be between ${min} and ${max} ${unit}`), { field: what }) }
  if (!(memoryMb >= policy.minMemoryMb && memoryMb <= policy.maxMemoryMb)) bad('memory_mb', policy.minMemoryMb, policy.maxMemoryMb, 'MB')
  if (!(cpuCores >= policy.minCpuCores && cpuCores <= policy.maxCpuCores)) bad('cpu_cores', policy.minCpuCores, policy.maxCpuCores, 'cores')
  if (!(diskGb >= policy.minDiskGb && diskGb <= policy.maxDiskGb)) bad('disk_gb', policy.minDiskGb, policy.maxDiskGb, 'GB')
}

module.exports = { _reset, MICRO, DEFAULTS, RANGES, current, save, validate, history, effective, quote, checkSpec }
