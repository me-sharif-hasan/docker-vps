'use strict'

const net = require('net')
const crypto = require('crypto')
const { createCollection } = require('./collection')

// "Allow only these IPs" rules for a server (U6). Records only: until the
// host enforces them they are status 'draft' and NOTHING is blocked.

let rules = createCollection('access-rules.json')
function _reset () { rules = createCollection('access-rules.json') }

const MAX_RULES_PER_SERVER = 20

function parseCidr (input) {
  const text = String(input || '').trim()
  const [addr, bitsRaw] = text.split('/')
  const family = net.isIP(addr)
  if (!family) throw new Error('Enter an IP address or range like 203.0.113.0/24')
  const max = family === 4 ? 32 : 128
  const bits = bitsRaw === undefined ? max : Number(bitsRaw)
  if (!Number.isInteger(bits) || bits < 0 || bits > max) throw new Error('The range size is not valid')
  if (bits === 0) throw new Error('0.0.0.0/0 would allow everyone; remove the rule instead')
  return { cidr: `${addr}/${bits}`, family }
}

function list (uuid) { return rules.filter(r => r.uuid === uuid).sort((a, b) => a.createdAt - b.createdAt) }
function listAll () { return rules.all() }

// target: 'all' (every published port) or a specific external port number.
function add (uuid, { cidr, note = '' }) {
  const parsed = parseCidr(cidr)
  if (list(uuid).length >= MAX_RULES_PER_SERVER) throw new Error(`A server can have ${MAX_RULES_PER_SERVER} rules`)
  if (list(uuid).some(r => r.cidr === parsed.cidr)) throw new Error('That address is already in the list')
  const rec = {
    ruleId: crypto.randomUUID(), uuid, type: 'allow', cidr: parsed.cidr,
    note: String(note || '').replace(/[^\x20-\x7e]/g, '').slice(0, 80), createdAt: Date.now()
  }
  return rules.set(rec.ruleId, rec)
}

function remove (uuid, ruleId) {
  const r = rules.get(ruleId)
  if (!r || r.uuid !== uuid) return false
  return rules.remove(ruleId)
}

function removeAllFor (uuid) { for (const r of list(uuid)) rules.remove(r.ruleId) }

module.exports = { _reset, parseCidr, list, listAll, add, remove, removeAllFor, MAX_RULES_PER_SERVER }
