'use strict'

const podmanClient = require('../podman-client')
const accounts = require('./accounts')
const sshKeys = require('./ssh-keys')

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
  const account = accounts.findByDevice(record.deviceId)
  const userKeys = account ? sshKeys.forServer(account.accountId, record.uuid) : []
  const content = sshKeys.authorizedKeysContent(record.publicKey, userKeys)
  const b64 = Buffer.from(content, 'utf8').toString('base64') // base64 charset only: nothing to inject
  const script =
    `echo ${b64} | base64 -d > ${AUTHORIZED_KEYS}.new && ` +
    `chmod 600 ${AUTHORIZED_KEYS}.new && chown labuser:labuser ${AUTHORIZED_KEYS}.new && ` +
    `mv ${AUTHORIZED_KEYS}.new ${AUTHORIZED_KEYS}`
  await podmanClient.podman(['exec', `lab-${record.uuid}`, 'sh', '-c', script])
  return { keys: userKeys.length }
}

function register (lifecycle) {
  lifecycle.onServerStarted(applyAuthorizedKeys)
}

module.exports = { applyAuthorizedKeys, register, AUTHORIZED_KEYS }
