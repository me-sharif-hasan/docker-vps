'use strict'

const fs = require('fs')
const {
  S3Client, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand, ListObjectsV2Command
} = require('@aws-sdk/client-s3')
const { Upload } = require('@aws-sdk/lib-storage')
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner')

// Cloudflare R2 (S3-compatible) holds server backups. Credentials come from
// real process env on the host (this project has no dotenv - see
// .env.example's own comment), never hardcoded.
//
// Layout:
//   lab-backups/<uuid>/<createdAtMs>.tar   one object per backup, never
//                                          overwritten - a failed upload can
//                                          therefore never destroy the last
//                                          good backup.
//   lab-snapshots/<uuid>.tar               LEGACY single object written by
//                                          earlier versions. Still read (and
//                                          deleted) so existing saved servers
//                                          keep restoring; never written.

let clientFactory = buildClient

// Streams a body into the store. Test seam alongside the client factory.
let uploader = async (client, params) => {
  const upload = new Upload({ client, params })
  await upload.done()
}

function buildClient () {
  const accountId = process.env.R2_ACCOUNT_ID
  const accessKeyId = process.env.R2_ACCESS_KEY
  const secretAccessKey = process.env.R2_SECRET_KEY
  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error('R2 credentials missing - set R2_ACCOUNT_ID, R2_ACCESS_KEY, R2_SECRET_KEY')
  }
  return new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey }
  })
}

// Test seam: lets tests swap in a fake object store.
function _setClientFactory (fn, upload) {
  clientFactory = fn || buildClient
  uploader = upload || (async (client, params) => {
    const u = new Upload({ client, params })
    await u.done()
  })
}

function bucketName () {
  const bucket = process.env.R2_BUCKET
  if (!bucket) throw new Error('R2 bucket missing - set R2_BUCKET')
  return bucket
}

function legacyKeyFor (uuid) {
  return `lab-snapshots/${uuid}.tar`
}

function prefixFor (uuid) {
  return `lab-backups/${uuid}/`
}

function backupKeyFor (uuid, createdAt) {
  return `${prefixFor(uuid)}${createdAt}.tar`
}

// Kept for callers that only need "the key a snapshot would have".
const keyFor = legacyKeyFor

async function headOrNull (client, key) {
  try {
    return await client.send(new HeadObjectCommand({ Bucket: bucketName(), Key: key }))
  } catch (err) {
    if (err.name === 'NotFound' || err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) return null
    throw err
  }
}

// Streams [bodyStream] (e.g. a `podman export` child's stdout) into a NEW
// object. Returns the real stored size. Never touches any existing backup.
async function uploadSnapshotStream (uuid, bodyStream, { createdAt = Date.now() } = {}) {
  const client = clientFactory()
  const key = backupKeyFor(uuid, createdAt)
  await uploader(client, { Bucket: bucketName(), Key: key, Body: bodyStream })

  const head = await client.send(new HeadObjectCommand({ Bucket: bucketName(), Key: key }))
  return { key, sizeBytes: head.ContentLength ?? null, createdAt }
}

// For objects other than a server's disk. Returns the stored size.
async function putStream (key, body) {
  const client = clientFactory()
  await uploader(client, { Bucket: bucketName(), Key: key, Body: body })
  const head = await client.send(new HeadObjectCommand({ Bucket: bucketName(), Key: key }))
  return head.ContentLength ?? null
}

async function listKeys (prefix) {
  const client = clientFactory()
  const out = []
  let token
  do {
    const res = await client.send(new ListObjectsV2Command({ Bucket: bucketName(), Prefix: prefix, ContinuationToken: token }))
    out.push(...(res.Contents || []).map(o => o.Key))
    token = res.IsTruncated ? res.NextContinuationToken : undefined
  } while (token)
  return out
}

async function deleteObject (key) {
  const client = clientFactory()
  await client.send(new DeleteObjectCommand({ Bucket: bucketName(), Key: key }))
}

// Newest first. Includes the legacy object (flagged) when it exists, as the
// oldest candidate.
async function listBackups (uuid) {
  const client = clientFactory()
  const out = []
  let token
  do {
    const res = await client.send(new ListObjectsV2Command({
      Bucket: bucketName(), Prefix: prefixFor(uuid), ContinuationToken: token
    }))
    for (const obj of res.Contents || []) {
      const createdAt = Number(obj.Key.slice(prefixFor(uuid).length).replace(/\.tar$/, ''))
      if (!Number.isFinite(createdAt)) continue
      out.push({ key: obj.Key, sizeBytes: obj.Size ?? null, createdAt, legacy: false })
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined
  } while (token)

  out.sort((a, b) => b.createdAt - a.createdAt)

  const legacy = await headOrNull(client, legacyKeyFor(uuid))
  if (legacy) {
    out.push({
      key: legacyKeyFor(uuid),
      sizeBytes: legacy.ContentLength ?? null,
      createdAt: legacy.LastModified ? new Date(legacy.LastModified).getTime() : 0,
      legacy: true
    })
  }
  return out
}

// Downloads one backup object to [destPath] and checks the byte count
// against what the store reported. Returns true; throws on any failure
// (including a missing object - callers list first, so "missing" here means
// a race, not "never snapshotted").
async function downloadBackupToFile (key, destPath) {
  const client = clientFactory()
  const response = await client.send(new GetObjectCommand({ Bucket: bucketName(), Key: key }))

  let written = 0
  await new Promise((resolve, reject) => {
    const writeStream = fs.createWriteStream(destPath)
    response.Body.on('data', chunk => { written += chunk.length })
    response.Body.pipe(writeStream)
    response.Body.on('error', reject)
    writeStream.on('error', reject)
    writeStream.on('finish', resolve)
  })
  if (response.ContentLength != null && written !== response.ContentLength) {
    throw new Error(`Backup download truncated: got ${written} of ${response.ContentLength} bytes`)
  }
  if (written === 0) throw new Error('Backup download was empty')
  return true
}

// One backup as a stream, for passing straight on without a local copy.
async function openBackupStream (key) {
  const response = await clientFactory().send(new GetObjectCommand({ Bucket: bucketName(), Key: key }))
  return response.Body
}

// Keeps the [keep] newest versioned backups, deletes older ones. Never
// deletes the newest, and never touches the legacy object. keep < 1 is
// clamped to 1.
async function pruneBackups (uuid, keep) {
  const retain = Math.max(1, Math.floor(keep) || 1)
  const versions = (await listBackups(uuid)).filter(b => !b.legacy)
  const doomed = versions.slice(retain)
  for (const b of doomed) await deleteObject(b.key)
  return doomed.map(b => b.key)
}

// Removes every backup of [uuid], versioned and legacy. Only for a real
// deletion (admin force delete, or reclaim grace expiry).
async function deleteSnapshot (uuid) {
  const all = await listBackups(uuid)
  for (const b of all) await deleteObject(b.key)
}

// Short-lived download link straight from R2, so a big backup never streams
// through this server. [key] must be one of [uuid]'s own backups.
let signer = getSignedUrl
function _setSigner (fn) { signer = fn || getSignedUrl }

async function presignedDownloadUrl (uuid, key, { expiresIn = 300, filename = 'backup.tar' } = {}) {
  const ours = key === legacyKeyFor(uuid) || (key.startsWith(prefixFor(uuid)) && !key.slice(prefixFor(uuid).length).includes('/'))
  if (!ours) throw new Error('Backup not found')
  const client = clientFactory()
  const safeName = String(filename).replace(/[^A-Za-z0-9._-]/g, '_')
  return signer(client, new GetObjectCommand({
    Bucket: bucketName(), Key: key,
    ResponseContentDisposition: `attachment; filename="${safeName}"`
  }), { expiresIn })
}

function isConfigured () {
  return !!(process.env.R2_ACCOUNT_ID && process.env.R2_ACCESS_KEY && process.env.R2_SECRET_KEY && process.env.R2_BUCKET)
}

module.exports = {
  putStream,
  listKeys,
  openBackupStream,
  isConfigured,
  presignedDownloadUrl,
  _setSigner,
  keyFor,
  legacyKeyFor,
  backupKeyFor,
  uploadSnapshotStream,
  listBackups,
  downloadBackupToFile,
  pruneBackups,
  deleteObject,
  deleteSnapshot,
  _setClientFactory
}
