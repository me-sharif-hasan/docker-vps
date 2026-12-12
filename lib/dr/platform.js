'use strict'

// Everything except server disks: accounts, purchases, server records,
// settings and the secrets the code needs to use them. With this file and the
// source code, a new machine knows every customer again.

const fs = require('fs')
const path = require('path')
const { dataDir } = require('../platform/paths')
const { parseEnv } = require('../load-env')

const rootDir = () => process.env.LABS_STORE_DIR || path.join(__dirname, '..', '..')

const ROOT_FILES = ['persisted-labs.json', 'verified-entitlements.json', 'settings.json', 'lifetime-bandwidth.json', 'snapshot-log.json', 'service-account.json', 'serviceaccount-new.json', '.env']
const SKIP_DATA = /(^|\/)(tmp|pre-restore-[^/]*)(\/|$)|\.bak$|\.corrupt-|\.tmp-/
// Stored values are sealed or signed with these, so the backup's copy wins.
const BACKUP_WINS = ['LABS_DATA_KEY', 'JWT_SECRET']
// Describe the old machine; the new one has its own.
const NEVER_CARRIED = ['HOST_IP']

function walk (dir, base = '') {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const rel = base ? `${base}/${entry.name}` : entry.name
    if (SKIP_DATA.test(rel)) return []
    if (entry.isDirectory()) return walk(path.join(dir, entry.name), rel)
    return entry.isFile() ? [rel] : []
  })
}

// Read in one go, with no await, so the files agree with each other.
function collect () {
  const files = {}
  const read = (name, full) => { if (fs.existsSync(full)) files[name] = fs.readFileSync(full).toString('base64') }
  for (const name of ROOT_FILES) read(`root/${name}`, path.join(rootDir(), name))
  for (const rel of walk(dataDir())) read(`data/${rel}`, path.join(dataDir(), rel))
  return files
}

function targetOf (name) {
  const [area, ...rest] = String(name).split('/')
  const rel = rest.join('/')
  if (area === 'root' && ROOT_FILES.includes(rel)) return path.join(rootDir(), rel)
  if (area === 'data' && rel && !rest.some(part => part === '..' || part === '.' || part === '' || part.includes('\\') || part.includes(':'))) return path.join(dataDir(), ...rest)
  throw new Error(`The file holds an unexpected entry: ${name}`)
}

function mergeEnv (current, restored) {
  const have = parseEnv(current)
  const from = parseEnv(restored)
  const take = Object.keys(from).filter(k => !NEVER_CARRIED.includes(k) && (BACKUP_WINS.includes(k) || !(k in have)))
  const kept = current.split('\n').filter(line => !take.some(k => new RegExp(`^\\s*(export\\s+)?${k}=`).test(line)))
  const added = restored.split('\n').filter(line => take.some(k => new RegExp(`^\\s*(export\\s+)?${k}=`).test(line)))
  return [...kept.join('\n').replace(/\n*$/, '').split('\n'), ...added].filter((l, i) => i > 0 || l).join('\n') + '\n'
}

// A server whose disk is not on this machine must not be replaced with an
// empty one, or restored from an old cloud copy, before its file is uploaded.
function markAwaiting (json, hasDisk) {
  const records = JSON.parse(json)
  for (const record of Object.values(records)) {
    if (record.state !== 'deleted' && !hasDisk(record.uuid)) record.awaitingImport = true
  }
  return JSON.stringify(records, null, 2)
}

// Writes the backup over this system's files. The caller must restart the
// process at once: what is in memory is now stale.
function apply (files, { hasDisk = () => false, now = Date.now() } = {}) {
  const writes = Object.entries(files).map(([name, b64]) => ({ name, target: targetOf(name), data: Buffer.from(b64, 'base64') }))
  const keep = path.join(dataDir(), `pre-restore-${now}`)

  for (const w of writes) {
    if (w.name === 'root/.env' && fs.existsSync(w.target)) w.data = Buffer.from(mergeEnv(fs.readFileSync(w.target, 'utf8'), w.data.toString('utf8')))
    if (w.name === 'root/persisted-labs.json') w.data = Buffer.from(markAwaiting(w.data.toString('utf8'), hasDisk))
  }
  for (const w of writes) {
    if (fs.existsSync(w.target)) {
      const saved = path.join(keep, ...w.name.split('/'))
      fs.mkdirSync(path.dirname(saved), { recursive: true })
      fs.copyFileSync(w.target, saved)
    }
    fs.mkdirSync(path.dirname(w.target), { recursive: true })
    fs.writeFileSync(`${w.target}.tmp-dr`, w.data, { mode: 0o600 })
    fs.renameSync(`${w.target}.tmp-dr`, w.target)
  }
  return { files: writes.length, previousKeptIn: fs.existsSync(keep) ? keep : null }
}

module.exports = { collect, apply, mergeEnv }
