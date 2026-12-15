'use strict'

const { createCollection } = require('./collection')

// Plan catalogue, edited by admins (A3). A plan states what a server of that
// kind is MEANT to have. Whether the host actually applies these numbers to
// a running server is a separate switch (settings.applyPlanLimits, off by
// default): until it is on, new servers still get the built-in limits in
// lib/constants.js and the panel shows those real values, not the plan's.

let plans = createCollection('plans.json')

const DEFAULTS = [
  {
    planId: 'free-lab', name: 'Free lab', kind: 'lab', system: true,
    memoryMb: 200, cpuCores: 0.5, diskGb: 2, bandwidthGb: null,
    maxPorts: 0, maxSubdomains: 0, backupRetention: 0, playProductId: null, active: true
  },
  {
    planId: 'app-server-1', name: 'App Server', kind: 'server', system: false,
    memoryMb: 1024, cpuCores: 0.5, diskGb: 10, bandwidthGb: null,
    maxPorts: 5, maxSubdomains: 20, backupRetention: 3, playProductId: 'serverkit_pro_plus', active: true
  }
]

function seed () {
  for (const p of DEFAULTS) {
    const have = plans.get(p.planId)
    if (!have) plans.set(p.planId, { ...p })
    // plans saved before subdomains existed get the default once
    else if (have.maxSubdomains === undefined) plans.set(p.planId, { ...have, maxSubdomains: p.maxSubdomains })
    // own domains raised the built-in allowance from 5 to 20, once
    else if (p.planId === 'app-server-1' && have.maxSubdomains === 5 && !have.raisedSubdomains) plans.set(p.planId, { ...have, maxSubdomains: p.maxSubdomains, raisedSubdomains: true })
  }
}
seed()

function _reset () { plans = createCollection('plans.json'); seed() }

const LIMITS = {
  memoryMb: [64, 65536], cpuCores: [0.1, 64], diskGb: [1, 4096], bandwidthGb: [1, 1_000_000],
  maxPorts: [0, 100], maxSubdomains: [0, 50], backupRetention: [0, 50]
}

function validate (input, { partial = false } = {}) {
  const out = {}
  if ('name' in input || !partial) {
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 60) throw new Error('Plan name is required (max 60 characters)')
    out.name = input.name.trim()
  }
  for (const [field, [min, max]] of Object.entries(LIMITS)) {
    if (!(field in input)) { if (!partial && !['bandwidthGb', 'maxSubdomains'].includes(field)) throw new Error(`${field} is required`); continue }
    if (field === 'bandwidthGb' && input[field] === null) { out[field] = null; continue }
    const n = Number(input[field])
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${field} must be between ${min} and ${max}`)
    out[field] = n
  }
  if ('playProductId' in input) {
    if (input.playProductId !== null && (typeof input.playProductId !== 'string' || !/^[a-z0-9_.]{1,100}$/.test(input.playProductId))) throw new Error('playProductId is not a valid Play product id')
    out.playProductId = input.playProductId
  }
  if ('active' in input) out.active = !!input.active
  // Shown on the web panel; only priced server plans can be ordered there.
  if ('webPrice' in input) out.webPrice = String(input.webPrice || '').trim().slice(0, 40)
  if ('kind' in input) {
    if (!['lab', 'server'].includes(input.kind)) throw new Error('kind must be lab or server')
    out.kind = input.kind
  }
  return out
}

function list () { return plans.all() }
function get (planId) { return plans.get(planId) }

function create (input) {
  const id = String(input.planId || '').trim()
  if (!/^[a-z0-9-]{3,40}$/.test(id)) throw new Error('planId must be 3-40 lowercase letters, digits or dashes')
  if (plans.get(id)) throw new Error('A plan with that id already exists')
  const body = validate({ kind: 'server', active: true, playProductId: null, bandwidthGb: null, maxSubdomains: 0, ...input })
  return plans.set(id, { planId: id, system: false, ...body })
}

function update (planId, input) {
  const existing = plans.get(planId)
  if (!existing) throw new Error('Plan not found')
  const patch = validate(input, { partial: true })
  if (existing.system) { delete patch.kind; delete patch.playProductId }
  return plans.set(planId, { ...existing, ...patch })
}

// Deleting a plan that servers use would orphan them; plans are retired by
// setting active:false instead. System plans can never be removed.
function remove (planId) {
  const existing = plans.get(planId)
  if (!existing) throw new Error('Plan not found')
  if (existing.system) throw new Error('The built-in plan cannot be removed')
  return plans.remove(planId)
}

// lib/platform/allowances.js names the plan of the servers it gave out.
// Several features can give a device its own plan (given servers, API VMs).
const deviceProviders = []
function setDevicePlan (fn) { deviceProviders.push(fn) }
// A plan whose `enforced` flag is set is applied to the container even while
// settings.applyPlanLimits is off (API VMs are sold by size).
function ownPlanFor (deviceId) {
  for (const provide of deviceProviders) { const plan = provide(deviceId); if (plan) return plan }
  return null
}

// Which plan a device's entitlement maps to. A verified Play product that a
// plan names wins; otherwise any persisted entitlement gets the first active
// server plan, everything else the free lab.
function planFor (entitlement, verifiedRecord, deviceId = null) {
  const own = deviceId && entitlement && entitlement.persisted && ownPlanFor(deviceId)
  if (own) return own
  if (verifiedRecord && verifiedRecord.productId) {
    const byProduct = plans.find(p => p.active && p.playProductId === verifiedRecord.productId)
    if (byProduct) return byProduct
  }
  if (entitlement && entitlement.persisted) {
    const server = plans.find(p => p.active && p.kind === 'server')
    if (server) return server
  }
  return plans.get('free-lab')
}

module.exports = { _reset, list, get, create, update, remove, planFor, setDevicePlan, ownPlanFor, LIMITS }
