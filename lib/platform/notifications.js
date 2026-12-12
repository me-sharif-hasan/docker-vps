'use strict'

const crypto = require('crypto')
const { createCollection } = require('./collection')

// In-panel notifications (U9) and platform-wide announcements (A9).
// Delivery by email/push is NOT part of this module; see mailer.js / alerts.js.

let notes = createCollection('notifications.json')
let announcements = createCollection('announcements.json')
function _reset () { notes = createCollection('notifications.json'); announcements = createCollection('announcements.json') }

const MAX_PER_ACCOUNT = 200

// dedupeKey stops a sweep re-creating the same notification every run.
function add (accountId, { type, title, body, dedupeKey = null }) {
  if (dedupeKey && notes.find(n => n.accountId === accountId && n.dedupeKey === dedupeKey)) return null
  const rec = { id: crypto.randomUUID(), accountId, type, title: String(title).slice(0, 120), body: String(body).slice(0, 500), dedupeKey, createdAt: Date.now(), readAt: null }
  notes.set(rec.id, rec)
  const mine = list(accountId, 10_000)
  for (const old of mine.slice(MAX_PER_ACCOUNT)) notes.remove(old.id)
  return rec
}

function list (accountId, limit = 50) {
  return notes.filter(n => n.accountId === accountId).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit)
}

function unreadCount (accountId) { return notes.filter(n => n.accountId === accountId && !n.readAt).length }

function markRead (accountId, id = null, now = Date.now()) {
  let n = 0
  for (const rec of notes.filter(x => x.accountId === accountId && !x.readAt && (id === null || x.id === id))) {
    rec.readAt = now; notes.set(rec.id, rec); n++
  }
  return n
}

function moveAccount (from, to) { for (const n of notes.filter(x => x.accountId === from)) notes.set(n.id, { ...n, accountId: to }) }

function removeAllFor (accountId) { for (const n of notes.filter(x => x.accountId === accountId)) notes.remove(n.id) }

// ── notices (announcements) ────────────────────────────────────────────
const LEVELS = ['info', 'warning', 'maintenance', 'urgent']
// all: anyone. subscribers: has a saved server. domains: has their own domain.
const AUDIENCES = ['all', 'subscribers', 'domains', 'one']

// Active notices a particular reader should see.
function noticesFor ({ subscriber = false, hasDomains = false, deviceId = null } = {}, now = Date.now()) {
  // A notice for one user carries their device and is never shown to anyone else.
  const reach = { all: true, subscribers: subscriber, domains: hasDomains, one: false }
  return activeAnnouncements(now)
    .filter(a => a.audience === 'one' ? !!deviceId && a.deviceId === deviceId : reach[a.audience || 'all'])
    .map(a => ({ id: a.id, title: a.title, body: a.body, level: a.level, createdAt: a.createdAt }))
}

function announce ({ title, body, level = 'info', audience = 'all', days = null, expiresAt = null, user = '' }, adminId, now = Date.now()) {
  if (!LEVELS.includes(level)) throw new Error(`level must be one of ${LEVELS.join(', ')}`)
  if (!AUDIENCES.includes(audience)) throw new Error(`audience must be one of ${AUDIENCES.join(', ')}`)
  if (days !== null && days !== '') {
    const n = Number(days)
    if (!Number.isInteger(n) || n < 1 || n > 365) throw new Error('days must be 1 to 365, or empty')
    expiresAt = now + n * 24 * 60 * 60 * 1000
  }
  if (!String(title || '').trim() || !String(body || '').trim()) throw new Error('Title and message are required')
  const deviceId = audience === 'one' ? deviceOf(String(user || '').trim()) : null
  const known = deviceId ? targets().find(t => t.deviceId === deviceId) : null
  const rec = { id: crypto.randomUUID(), ...(deviceId ? { deviceId, user: known.email || known.server || deviceId.slice(0, 16) } : {}), title: String(title).trim().slice(0, 120), body: String(body).trim().slice(0, 1000), level, audience, createdAt: now, expiresAt, createdBy: adminId }
  return announcements.set(rec.id, rec)
}

// An admin names a user by their server's name or ID, or by device ID.
function deviceOf (user) {
  const persisted = require('../persisted-lab-store')
  const uuid = require('./instance-names').uuidFor(user.toLowerCase()) || user
  const record = user && persisted.findByUuid(uuid)
  if (record) return record.deviceId
  if (user && targets().some(t => t.deviceId === user)) return user
  throw new Error('No user found for that server name, server ID or device ID')
}

// Every device a notice can be addressed to, with what helps tell them apart.
function targets () {
  const persisted = require('../persisted-lab-store')
  const plans = require('../verified-entitlement-store')
  const accounts = require('./accounts')
  const { nameFor } = require('./instance-names')
  const ids = new Set([...persisted.all(), ...plans.all(), ...accounts.all().flatMap(a => a.deviceIds.map(deviceId => ({ deviceId })))].map(r => r.deviceId))
  return [...ids].map(deviceId => {
    const record = persisted.get(deviceId)
    const account = accounts.findByDevice(deviceId)
    return {
      deviceId,
      email: (account && account.email) || null,
      server: record ? nameFor(record.uuid) || record.uuid : null,
      state: record ? record.state : null,
      plan: plans.get(deviceId)?.active ? 'subscribed' : null
    }
  }).sort((a, b) => !!b.server - !!a.server || String(a.email || a.server || a.deviceId).localeCompare(String(b.email || b.server || b.deviceId)))
}

function activeAnnouncements (now = Date.now()) {
  return announcements.filter(a => !a.expiresAt || a.expiresAt > now).sort((a, b) => b.createdAt - a.createdAt)
}

function allAnnouncements () { return announcements.all().sort((a, b) => b.createdAt - a.createdAt) }
function removeAnnouncement (id) { return announcements.remove(id) }

module.exports = { _reset, moveAccount, targets, add, list, unreadCount, markRead, removeAllFor, announce, noticesFor, activeAnnouncements, allAnnouncements, removeAnnouncement }
