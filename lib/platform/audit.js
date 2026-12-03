'use strict'

const fs = require('fs')
const crypto = require('crypto')
const { dataFile } = require('./paths')

// Append-only, hash-chained audit log. Each entry's hash covers the
// previous entry's hash, so editing or deleting a past line is detectable
// with verifyChain(). Honest limit: this is tamper-EVIDENT, not
// tamper-PROOF - someone with write access to the file and the code can
// rewrite the whole chain. For real immutability, ship the log (or just the
// latest hash) off the server.

const MAX_IN_MEMORY = 5000
const entries = []
let seq = 0
let lastHash = 'GENESIS'
let loaded = false
let skippedLines = 0

function file () { return dataFile('audit.log') }

function hashOf (prev, body) {
  return crypto.createHash('sha256').update(prev).update(JSON.stringify(body)).digest('hex')
}

function bodyOf (e) {
  return [e.seq, e.at, e.actor, e.accountId, e.action, e.target, e.meta]
}

function load () {
  if (loaded) return
  loaded = true
  if (!fs.existsSync(file())) return
  for (const line of fs.readFileSync(file(), 'utf8').split('\n')) {
    if (!line) continue
    try {
      const e = JSON.parse(line)
      entries.push(e)
      seq = e.seq
      lastHash = e.hash
    } catch { skippedLines++ }
  }
  if (entries.length > MAX_IN_MEMORY) entries.splice(0, entries.length - MAX_IN_MEMORY)
}

// actor: { type: 'user' | 'admin' | 'system', id }
// accountId: whose activity feed this belongs to (null for admin/system-only)
function record ({ actor, accountId = null, action, target = null, meta = {}, at = Date.now() }) {
  load()
  const entry = { seq: ++seq, at, actor, accountId, action, target, meta, prev: lastHash }
  entry.hash = hashOf(lastHash, bodyOf(entry))
  lastHash = entry.hash
  entries.push(entry)
  if (entries.length > MAX_IN_MEMORY) entries.shift()
  fs.appendFileSync(file(), JSON.stringify(entry) + '\n')
  return entry
}

function forAccount (accountId, limit = 100) {
  load()
  return entries.filter(e => e.accountId === accountId).slice(-limit).reverse()
}

function recent (limit = 200, pred = null) {
  load()
  const pool = pred ? entries.filter(pred) : entries
  return pool.slice(-limit).reverse()
}

// Re-reads the whole file and checks every link. Returns
// { ok, entries, brokenAt?, skippedLines }.
function verifyChain () {
  if (!fs.existsSync(file())) return { ok: true, entries: 0, skippedLines: 0 }
  let prev = 'GENESIS'
  let count = 0
  let skipped = 0
  for (const line of fs.readFileSync(file(), 'utf8').split('\n')) {
    if (!line) continue
    let e
    try { e = JSON.parse(line) } catch { skipped++; continue }
    if (e.prev !== prev || e.hash !== hashOf(prev, bodyOf(e))) {
      return { ok: false, entries: count, brokenAt: e.seq, skippedLines: skipped }
    }
    prev = e.hash
    count++
  }
  return { ok: true, entries: count, skippedLines: skipped }
}

function status () { load(); return { entries: entries.length, lastSeq: seq, skippedLines } }

module.exports = { record, forAccount, recent, verifyChain, status }
