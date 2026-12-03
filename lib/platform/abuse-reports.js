'use strict'

const crypto = require('crypto')
const { createCollection } = require('./collection')

// Abuse inbox (A7): anyone can report a site hosted on the platform.
// Plain text, size-capped, never rendered as HTML.

let reports = createCollection('abuse-reports.json')
function _reset () { reports = createCollection('abuse-reports.json') }

const MAX_OPEN = 500

function submit ({ target, details, contact }) {
  const t = String(target || '').trim().slice(0, 300)
  const d = String(details || '').trim().slice(0, 3000)
  if (!t) throw new Error('Say which site or address you are reporting')
  if (d.length < 10) throw new Error('Please describe the problem (at least 10 characters)')
  if (reports.filter(r => r.status === 'open').length >= MAX_OPEN) throw new Error('The inbox is full. Try again later.')
  const rec = { reportId: crypto.randomUUID(), target: t, details: d, contact: String(contact || '').trim().slice(0, 200) || null, status: 'open', createdAt: Date.now(), resolvedAt: null, resolvedBy: null, note: null }
  return reports.set(rec.reportId, rec)
}

function list (status = null) { return reports.filter(r => !status || r.status === status).sort((a, b) => b.createdAt - a.createdAt) }

function resolve (reportId, adminId, note = null) {
  const r = reports.get(reportId)
  if (!r) throw new Error('Report not found')
  return reports.set(reportId, { ...r, status: 'resolved', resolvedAt: Date.now(), resolvedBy: adminId, note: note ? String(note).slice(0, 500) : null })
}

module.exports = { _reset, submit, list, resolve }
