'use strict'

// Downloads a database's nightly copy as plain SQL.
// Usage, on the API machine with .env loaded: node ops/restore-database.js db_xxxxxxxxxxxx out.sql

const fs = require('fs')
const { pipeline } = require('stream/promises')
const { GetObjectCommand, S3Client } = require('@aws-sdk/client-s3')
const { keyOf, passphrase } = require('../lib/platform/databases/backup')
const { readArchive } = require('../lib/dr/archive')
const { NAME } = require('../lib/platform/databases/pg-admin')

async function main () {
  const [name, file] = process.argv.slice(2)
  if (!NAME.test(name || '') || !file) throw new Error('Usage: node ops/restore-database.js <database> <output.sql>')
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY, R2_SECRET_KEY, R2_BUCKET } = process.env
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: R2_ACCESS_KEY, secretAccessKey: R2_SECRET_KEY }
  })
  const object = await client.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: keyOf(name) }))
  const { meta, payload } = await readArchive(passphrase(), object.Body)
  await pipeline(payload, fs.createWriteStream(file, { mode: 0o600 }))
  console.log(`Saved ${name} as of ${new Date(meta.exportedAt).toISOString()} to ${file}`)
}

main().catch((err) => { console.error(err.message); process.exit(1) })
