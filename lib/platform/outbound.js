'use strict'

// Outbound messages: email (mail API webhook) and operator alerts (phone
// push webhook such as ntfy/Telegram bridge). Neither is configured by
// default and neither can be tested without a real endpoint.
//
//   MAIL_WEBHOOK_URL   POST {to, subject, text} JSON; 2xx = sent. For Resend:
//                      https://api.resend.com/emails with MAIL_FROM set.
//   MAIL_WEBHOOK_TOKEN optional Bearer token for it.
//   ALERT_WEBHOOK_URL  POST {title, message, level} JSON.
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID  the same alerts as a Telegram message.
//
// SMTP itself stays blocked on servers (design rule N8); mail goes through
// an HTTPS mail API only.

let fetchImpl = (...args) => fetch(...args)
function _setFetch (fn) { fetchImpl = fn || ((...args) => fetch(...args)) }

function mailConfigured () { return !!process.env.MAIL_WEBHOOK_URL }
function telegramConfigured () { return !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) }
function alertsConfigured () { return !!process.env.ALERT_WEBHOOK_URL || telegramConfigured() }

// The request address holds the bot token, so a failure is reported by status
// or kind only, never with the error text.
async function telegram (text) {
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text: text.slice(0, 4000), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000)
    })
    return res.ok ? null : `Telegram answered ${res.status}`
  } catch { return 'Telegram could not be reached' }
}

async function post (url, body, token) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000)
  })
  if (!res.ok) throw new Error(`Webhook answered ${res.status}`)
}

// MAIL_FROM and attachments follow the Resend request body.
async function sendMail ({ to, subject, text, attachments }) {
  if (!mailConfigured()) throw new Error('Email sending is not configured on this server')
  const from = process.env.MAIL_FROM
  await post(process.env.MAIL_WEBHOOK_URL, { to, subject, text, ...(from ? { from } : {}), ...(attachments ? { attachments } : {}) }, process.env.MAIL_WEBHOOK_TOKEN)
}

// Never throws: an alert failing must not break the work that raised it.
async function alert ({ title, message, level = 'warning' }) {
  if (!alertsConfigured()) return { sent: false, reason: 'not configured' }
  const failures = []
  if (process.env.ALERT_WEBHOOK_URL) {
    try { await post(process.env.ALERT_WEBHOOK_URL, { title, message, level }) } catch (err) { failures.push(err.message) }
  }
  if (telegramConfigured()) {
    const failed = await telegram(`${title}\n\n${message}`)
    if (failed) failures.push(failed)
  }
  if (!failures.length) return { sent: true }
  console.error('[alert] delivery failed:', failures.join('; '))
  return { sent: false, reason: failures.join('; ') }
}

module.exports = { _setFetch, mailConfigured, alertsConfigured, sendMail, alert }
