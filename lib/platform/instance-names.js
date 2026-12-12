'use strict'

const crypto = require('crypto')
const { createCollection } = require('./collection')
const persistedStore = require('../persisted-lab-store')
const { reason } = require('./reason')

// The unique name of a saved server, keyed by its uuid so it survives a
// restore, key rotation or device change. It is shaped as one DNS label
// because routing is expected to use it as a subdomain. A name is only held
// while its server exists.

const PATTERN = /^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/
const RESERVED = new Set([
  'admin', 'api', 'app', 'assets', 'blog', 'cdn', 'dashboard', 'dev', 'docs', 'ftp', 'help', 'internal',
  'localhost', 'mail', 'panel', 'root', 'serverkit', 'serverkitlabs', 'smtp', 'ssh', 'staging', 'static',
  'status', 'support', 'test', 'www'
])
const ADJECTIVES = ['amber', 'bold', 'brave', 'bright', 'calm', 'clever', 'coral', 'crisp', 'eager', 'gentle', 'golden', 'happy', 'keen', 'lucky', 'mellow', 'misty', 'noble', 'quick', 'quiet', 'rapid', 'silver', 'solar', 'swift', 'vivid']
const NOUNS = ['badger', 'beacon', 'cedar', 'comet', 'falcon', 'fjord', 'harbor', 'heron', 'lynx', 'maple', 'meadow', 'orbit', 'otter', 'panda', 'pine', 'raven', 'reef', 'river', 'rocket', 'sparrow', 'summit', 'tiger', 'willow', 'wolf']

let names = createCollection('instance-names.json')

function _reset () { names = createCollection('instance-names.json') }

class InstanceNameError extends Error {
  constructor (message, statusCode) {
    super(message)
    this.statusCode = statusCode
  }
}

const live = (uuid) => {
  const record = persistedStore.findByUuid(uuid)
  return !!record && record.state !== 'deleted'
}

function holder (name) {
  return names.find(entry => entry.name === name)
}

function pick (list) { return list[crypto.randomInt(list.length)] }

function generate () {
  for (;;) {
    const name = `${pick(ADJECTIVES)}-${pick(NOUNS)}-${crypto.randomBytes(2).toString('hex')}`
    if (!holder(name)) return name
  }
}

// The server's name, generating one the first time it is asked for.
function nameFor (uuid) {
  const entry = names.get(uuid)
  if (entry) return entry.name
  return names.set(uuid, { uuid, name: generate(), custom: false }).name
}

function normalise (input) {
  const name = String(input || '').trim().toLowerCase()
  if (!PATTERN.test(name) || name.includes('--')) {
    throw Object.assign(new InstanceNameError('Use 3 to 30 letters, numbers or single hyphens, not starting or ending with a hyphen', 400), { reason: reason('name_rules') })
  }
  if (RESERVED.has(name)) throw Object.assign(new InstanceNameError('That name is already taken', 409), { reason: reason('name_taken') })
  return name
}

function rename (uuid, input) {
  const name = normalise(input)
  // an extra address held by another server also counts as taken
  const extra = require('./subdomains').holder(name)
  if (extra && extra.uuid !== uuid) throw Object.assign(new InstanceNameError('That name is already taken', 409), { reason: reason('name_taken') })
  const other = holder(name)
  if (other && other.uuid !== uuid) {
    if (live(other.uuid)) throw Object.assign(new InstanceNameError('That name is already taken', 409), { reason: reason('name_taken') })
    names.remove(other.uuid)
  }
  return names.set(uuid, { uuid, name, custom: true }).name
}

// The server that holds a name, or null. Read only: never generates a name.
function uuidFor (name) {
  const entry = holder(String(name || '').toLowerCase())
  return entry && live(entry.uuid) ? entry.uuid : null
}

module.exports = { uuidFor, nameFor, rename, normalise, InstanceNameError, _reset }
