'use strict'

const podmanClient = require('../podman-client')
const accounts = require('./accounts')
const sshKeys = require('./ssh-keys')
const hostExec = require('../hosts/exec')
const placement = require('../hosts/placement')

// Writes a saved server's authorized_keys: the platform's own key (the app
// and the SSH gateway depend on it) plus the owner's extra public keys.
//
// The container entrypoint rewrites authorized_keys from the platform key on
// every boot, so this runs after every start (lifecycle.onServerStarted) and
// whenever the owner changes keys.
//
// NOT verified against a real container in this repo's tests: the
// command is exercised with a fake podman only.

const AUTHORIZED_KEYS = '/home/labuser/.ssh/authorized_keys'

async function applyAuthorizedKeys (record) {
  // The container lives on the host named in its record.
  return hostExec.runOn(placement.hostForRecord(record), () => applyHere(record))
}

async function applyHere (record) {
  const account = accounts.findByDevice(record.deviceId)
  // API VMs have no account: the keys their client sent at creation are used.
  const userKeys = account ? sshKeys.forServer(account.accountId, record.uuid) : require('../api/vms').extraKeysFor(record.deviceId)
  const content = sshKeys.authorizedKeysContent(record.publicKey, userKeys)
  const b64 = Buffer.from(content, 'utf8').toString('base64') // base64 charset only: nothing to inject
  const script =
    `echo ${b64} | base64 -d > ${AUTHORIZED_KEYS}.new && ` +
    `chmod 600 ${AUTHORIZED_KEYS}.new && chown labuser:labuser ${AUTHORIZED_KEYS}.new && ` +
    `mv ${AUTHORIZED_KEYS}.new ${AUTHORIZED_KEYS}`
  await podmanClient.podman(['exec', `lab-${record.uuid}`, 'sh', '-c', script])
  return { keys: userKeys.length }
}

// Replaces the platform key (the one the app holds) for a RUNNING server.
// Order is what keeps the owner from being locked out:
//   1. new pair generated;
//   2. the new key is written into the container (a failure here changes
//      nothing - the record still holds the old, working key);
//   3. only then is the record saved; if THAT fails, the old key is written
//      back into the container before the error is rethrown.
// The owner's own added keys are kept throughout. The old app picks the new
// private key up through GET /labs/:uuid (its init/refresh overwrite the
// stored session), so no app change is needed for it to keep working.
async function rotateKey (uuid, deps = {}) {
  const lifecycle = deps.lifecycle || require('../persisted-lab-lifecycle')
  const store = deps.store || require('../persisted-lab-store')
  const generate = deps.generate || podmanClient.generateSshKeyPair
  return lifecycle.withServerLock(uuid, async () => {
    const record = store.findByUuid(uuid)
    if (!record) throw new Error('Session not found')
    if (record.state !== 'running') throw new Error('Start the server before changing its key')
    const { privateKey, publicKey } = await generate()
    await applyAuthorizedKeys({ ...record, publicKey })
    const rotatedAt = Date.now()
    try {
      store.set(record.deviceId, { ...record, privateKey, publicKey, keyRotatedAt: rotatedAt })
    } catch (err) {
      await applyAuthorizedKeys(record).catch(() => {})
      throw err
    }
    return { rotatedAt }
  })
}

function register (lifecycle) {
  lifecycle.onServerStarted(applyAuthorizedKeys)
}

module.exports = { applyAuthorizedKeys, rotateKey, register, AUTHORIZED_KEYS }
