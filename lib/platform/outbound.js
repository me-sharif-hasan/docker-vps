'use strict'

// Outbound messages: email (mail API webhook) and operator alerts (phone
// push webhook such as ntfy/Telegram bridge). Neither is configured by
// default and neither can be tested without a real endpoint.
//
//   MAIL_WEBHOOK_URL   POST {to, subject, text} JSON; 2xx = sent.
//   MAIL_WEBHOOK_TOKEN optional Bearer token for it.
//   ALERT_WEBHOOK_URL  POST {title, message, level} JSON.
//
// SMTP itself stays blocked on servers (design rule N8); mail goes through
// an HTTPS mail API only.

let fetchImpl = (...args) => fetch(...args)
function _setFetch (fn) { fetchImpl = fn || ((...args) => fetch(...args)) }

function mailConfigured () { return !!process.env.MAIL_WEBHOOK_URL }
function alertsConfigured () { return !!process.env.ALERT_WEBHOOK_URL }

async function post (url, body, token) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000)
  })
  if (!res.ok) throw new Error(`Webhook answered ${res.status}`)
}

async function sendMail ({ to, subject, text }) {
  if (!mailConfigured()) throw new Error('Email sending is not configured on this server')
  await post(process.env.MAIL_WEBHOOK_URL, { to, subject, text }, process.env.MAIL_WEBHOOK_TOKEN)
}

// Never throws: an alert failing must not break the work that raised it.
async function alert ({ title, message, level = 'warning' }) {
  if (!alertsConfigured()) return { sent: false, reason: 'not configured' }
  try {
    await post(process.env.ALERT_WEBHOOK_URL, { title, message, level })
    return { sent: true }
  } catch (err) {
    console.error('[alert] delivery failed:', err.message)
    return { sent: false, reason: err.message }
  }
}

module.exports = { _setFetch, mailConfigured, alertsConfigured, sendMail, alert }
