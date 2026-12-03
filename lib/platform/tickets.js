'use strict'

const crypto = require('crypto')
const { createCollection } = require('./collection')

// Support tickets (U10 for users, A1 for admins). Plain text only: the UI
// renders it as text, never as HTML.

let tickets = createCollection('tickets.json')
function _reset () { tickets = createCollection('tickets.json') }

const MAX_OPEN_PER_ACCOUNT = 5
const MAX_MESSAGES = 200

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
  return tickets.set(ticketId, t)
}

function removeAllFor (accountId) { for (const t of forAccount(accountId)) tickets.remove(t.ticketId) }

module.exports = { _reset, open, get, forAccount, all, reply, setStatus, removeAllFor }
