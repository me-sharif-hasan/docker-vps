'use strict'

const { settings } = require('../../../settings')
const accounts = require('../accounts')
const outbound = require('../outbound')
const store = require('./store')
const { dump } = require('./dump')
const { MB } = require('./tiers')

// Database mail to the owner's verified Google address.

const emailOf = (record) => {
  const account = accounts.getById(record.accountId)
  return account && account.emailVerified ? account.email : null
}

async function sendBackup (record, subject, lines) {
  const to = emailOf(record)
  if (!to) throw new Error('No verified email for this database')
  const data = await dump(record.id, settings.databaseDumpMaxMb * MB)
  await outbound.sendMail({
    to,
    subject,
    text: lines.join('\n'),
    attachments: [{ filename: `${record.id}.sql.gz`, content: data.toString('base64') }]
  })
  const current = store.get(record.id)
  if (current) store.set(record.id, { ...current, lastDumpAt: Date.now() })
}

const warning = (record, days) => sendBackup(record, 'Your free database will be removed', [
  `Nothing has connected to ${record.id} for a while.`,
  `If that continues it will be blocked and then removed in about ${days} days.`,
  'Connect to it once to keep it. A backup is attached.'
])

const farewell = (record) => sendBackup(record, 'Your free database was removed', [
  `${record.id} was removed because nothing connected to it.`,
  'The last backup is attached. You can create a new database in the app.'
])

const onRequest = (record) => sendBackup(record, `Backup of ${record.id}`, ['The backup you asked for is attached.'])

module.exports = { warning, farewell, onRequest }
