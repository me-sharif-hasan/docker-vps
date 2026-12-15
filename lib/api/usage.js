'use strict'

const { createCollection } = require('../platform/collection')

// Credits used, per client, per UTC day, per VM. Written by the meter as it
// charges, read by the usage endpoints and the admin panel.

let rows = createCollection('api-usage.json') // `${clientId}|${day}` -> { clientId, day, micro, seconds, vms: { [vmId]: { micro, seconds } } }
function _reset () { rows = createCollection('api-usage.json') }

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10)
const nextMidnight = (ms) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) }

function add (clientId, day, vmId, micro, seconds) {
  const id = `${clientId}|${day}`
  const row = rows.get(id) || { clientId, day, micro: 0, seconds: 0, vms: {} }
  const vm = row.vms[vmId] || { micro: 0, seconds: 0 }
  vm.micro += micro; vm.seconds += seconds
  row.vms[vmId] = vm
  row.micro += micro; row.seconds += seconds
  rows.set(id, row)
}

// A refund takes the charge back out of the day it was made on.
function subtract (clientId, day, vmId, micro) { add(clientId, day, vmId, -micro, 0) }

// Every day from..to (inclusive, YYYY-MM-DD), zero days included, so a chart
// needs no gap filling. vmId narrows it to one VM.
function daily (clientId, from, to, vmId = null) {
  const out = []
  const end = Date.parse(`${to}T00:00:00Z`)
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= end; t += 86_400_000) {
    const day = dayOf(t)
    const row = rows.get(`${clientId}|${day}`)
    const vms = row ? Object.entries(row.vms).filter(([id]) => !vmId || id === vmId).map(([id, v]) => ({ vmId: id, micro: v.micro, seconds: v.seconds })) : []
    out.push({ day, micro: vms.reduce((s, v) => s + v.micro, 0), seconds: vms.reduce((s, v) => s + v.seconds, 0), vms })
  }
  return out
}

const spentOn = (clientId, day) => (rows.get(`${clientId}|${day}`) || { micro: 0 }).micro

module.exports = { _reset, dayOf, nextMidnight, add, subtract, daily, spentOn }
