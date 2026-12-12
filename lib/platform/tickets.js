'use strict'

const crypto = require('crypto')
const { createCollection } = require('./collection')

// Support tickets (U10 for users, A1 for admins). Plain text only: the UI
// renders it as text, never as HTML.

let tickets = createCollection('tickets.json')
function _reset () { tickets = createCollection('tickets.json') }

const MAX_OPEN_PER_ACCOUNT = 5
const MAX_MESSAGES = 200
const MAX_NOTES = 200
const PRIORITIES = ['low', 'normal', 'high', 'urgent']
const ACCESS_MS = 24 * 60 * 60 * 1000

function clean (text, max) {
  const t = String(text || '').trim()
  if (!t) throw new Error('Message cannot be empty')
  return t.slice(0, max)
}

function open (accountId, { subject, body, uuid = null }) {
  if (tickets.filter(t => t.accountId === accountId && t.status === 'open').length >= MAX_OPEN_PER_ACCOUNT) {
    throw new Error(`You can have ${MAX_OPEN_PER_ACCOUNT} open tickets at a time`)
  }
  const now = Date.now()
  const rec = {
    ticketId: crypto.randomUUID(), accountId, uuid, subject: clean(subject, 120), status: 'open', createdAt: now, updatedAt: now,
    messages: [{ from: 'user', body: clean(body, 4000), at: now }]
  }
  return tickets.set(rec.ticketId, rec)
}

// A ticket support starts itself, to tell an owner about a problem. It does not
// count against the owner's own limit of open tickets.
function openBySupport (accountId, { subject, body, uuid = null }, adminId) {
  const now = Date.now()
  const rec = {
    ticketId: crypto.randomUUID(), accountId, uuid, subject: clean(subject, 120), status: 'open', createdAt: now, updatedAt: now,
    assignee: adminId, messages: [{ from: 'admin', body: clean(body, 4000), at: now, adminId }]
  }
  return tickets.set(rec.ticketId, rec)
}

function must (ticketId) {
  const t = tickets.get(ticketId)
  if (!t) throw new Error('Ticket not found')
  return t
}

// The queue: an open ticket whose last word came from the owner.
function needsReply (t) { return t.status === 'open' && t.messages[t.messages.length - 1]?.from === 'user' }

// Support-only fields. Nothing here is ever shown to the owner.
function triage (ticketId, { priority, assignee } = {}) {
  const t = must(ticketId)
  if (priority !== undefined) {
    if (!PRIORITIES.includes(priority)) throw new Error(`Priority must be one of ${PRIORITIES.join(', ')}`)
    t.priority = priority
  }
  if (assignee !== undefined) t.assignee = assignee ? String(assignee).slice(0, 64) : null
  return tickets.set(ticketId, t)
}

function addNote (ticketId, body, adminId) {
  const t = must(ticketId)
  const notes = t.notes || []
  if (notes.length >= MAX_NOTES) throw new Error('This ticket has too many notes')
  t.notes = [...notes, { by: adminId, body: clean(body, 4000), at: Date.now() }]
  return tickets.set(ticketId, t)
}

// The owner's permission for support to open a terminal on the ticket's server.
function allowAccess (ticketId, allow, now = Date.now()) {
  const t = must(ticketId)
  if (allow && !t.uuid) throw new Error('This ticket is not about a server')
  if (allow && t.status !== 'open') throw new Error('Reopen the ticket first')
  t.accessUntil = allow ? now + ACCESS_MS : null
  return tickets.set(ticketId, t)
}

function accessUntil (t, now = Date.now()) { return t && t.status === 'open' && t.accessUntil > now ? t.accessUntil : null }

function get (ticketId) { return tickets.get(ticketId) }
function forAccount (accountId) { return tickets.filter(t => t.accountId === accountId).sort((a, b) => b.updatedAt - a.updatedAt) }
function all (status = null) { return tickets.filter(t => !status || t.status === status).sort((a, b) => b.updatedAt - a.updatedAt) }

function reply (ticketId, from, body, adminId = null) {
  const t = tickets.get(ticketId)
  if (!t) throw new Error('Ticket not found')
  if (t.messages.length >= MAX_MESSAGES) throw new Error('This ticket is full; open a new one')
  t.messages.push({ from, body: clean(body, 4000), at: Date.now(), ...(adminId ? { adminId } : {}) })
  t.updatedAt = Date.now()
  if (from === 'user') t.status = 'open' // a user reply reopens it
  return tickets.set(ticketId, t)
}

function setStatus (ticketId, status) {
  const t = tickets.get(ticketId)
  if (!t) throw new Error('Ticket not found')
  if (!['open', 'closed'].includes(status)) throw new Error('status must be open or closed')
  t.status = status; t.updatedAt = Date.now()
  if (status === 'closed') t.accessUntil = null // closing withdraws any access
  return tickets.set(ticketId, t)
}

function moveAccount (from, to) { for (const t of forAccount(from)) tickets.set(t.ticketId, { ...t, accountId: to }) }

function removeAllFor (accountId) { for (const t of forAccount(accountId)) tickets.remove(t.ticketId) }

module.exports = { PRIORITIES, _reset, moveAccount, open, openBySupport, needsReply, triage, addNote, allowAccess, accessUntil, get, forAccount, all, reply, setStatus, removeAllFor }
