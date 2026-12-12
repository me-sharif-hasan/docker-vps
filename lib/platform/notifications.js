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

function removeAllFor (accountId) { for (const n of notes.filter(x => x.accountId === accountId)) notes.remove(n.id) }

// ── notices (announcements) ────────────────────────────────────────────
const LEVELS = ['info', 'warning', 'maintenance', 'urgent']
// all: anyone. subscribers: has a saved server. domains: has their own domain.
const AUDIENCES = ['all', 'subscribers', 'domains']

// Active notices a particular reader should see.
function noticesFor ({ subscriber = false, hasDomains = false } = {}, now = Date.now()) {
  const reach = { all: true, subscribers: subscriber, domains: hasDomains }
  return activeAnnouncements(now)
    .filter(a => reach[a.audience || 'all'])
    .map(a => ({ id: a.id, title: a.title, body: a.body, level: a.level, createdAt: a.createdAt }))
}

function announce ({ title, body, level = 'info', audience = 'all', days = null, expiresAt = null }, adminId, now = Date.now()) {
  if (!LEVELS.includes(level)) throw new Error(`level must be one of ${LEVELS.join(', ')}`)
  if (!AUDIENCES.includes(audience)) throw new Error(`audience must be one of ${AUDIENCES.join(', ')}`)
  if (days !== null && days !== '') {
    const n = Number(days)
    if (!Number.isInteger(n) || n < 1 || n > 365) throw new Error('days must be 1 to 365, or empty')
    expiresAt = now + n * 24 * 60 * 60 * 1000
  }
  if (!String(title || '').trim() || !String(body || '').trim()) throw new Error('Title and message are required')
  const rec = { id: crypto.randomUUID(), title: String(title).trim().slice(0, 120), body: String(body).trim().slice(0, 1000), level, audience, createdAt: now, expiresAt, createdBy: adminId }
  return announcements.set(rec.id, rec)
}

function activeAnnouncements (now = Date.now()) {
  return announcements.filter(a => !a.expiresAt || a.expiresAt > now).sort((a, b) => b.createdAt - a.createdAt)
}

function allAnnouncements () { return announcements.all().sort((a, b) => b.createdAt - a.createdAt) }
function removeAnnouncement (id) { return announcements.remove(id) }

module.exports = { _reset, add, list, unreadCount, markRead, removeAllFor, announce, noticesFor, activeAnnouncements, allAnnouncements, removeAnnouncement }
