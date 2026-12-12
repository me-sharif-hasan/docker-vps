'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { listServersForDevice, deviceOwnsUuid } = require('../lib/panel-servers')

const now = 1_000_000
const UUID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const UUID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function deps({ sessions = [], persisted = null } = {}) {
  return {
    sessions: new Map(sessions.map(s => [s.uuid, s])),
    persistedStore: { get: () => persisted },
    host: '10.0.0.1',
    now
  }
}

test('lists only this device\'s free labs', () => {
  const d = deps({ sessions: [
    { uuid: UUID_A, deviceId: 'me', sshPort: 32001, createdAt: now - 1000, expiresAt: now + 60000, privateKey: 'SECRET', containerId: 'ctr-one', projectId: 7 },
    { uuid: UUID_B, deviceId: 'other', sshPort: 32002, expiresAt: now + 60000 }
  ] })
  const servers = listServersForDevice('me', d)
  assert.equal(servers.length, 1)
  assert.equal(servers[0].uuid, UUID_A)
  assert.equal(servers[0].kind, 'lab')
  assert.equal(servers[0].timeRemainingSeconds, 60)
})

test('responses never contain keys, container ids or project ids', () => {
  const d = deps({
    sessions: [{ uuid: UUID_A, deviceId: 'me', sshPort: 32001, expiresAt: now + 1, privateKey: 'SECRET', publicKey: 'PUB', containerId: 'c1', projectId: 7 }],
    persisted: { uuid: UUID_B, deviceId: 'me', state: 'running', sshPort: 32002, privateKey: 'SECRET2', containerId: 'ctr-two', projectId: 8, snapshotKey: 'k' }
  })
  const json = JSON.stringify(listServersForDevice('me', d))
  for (const leak of ['SECRET', 'PUB', 'ctr-one', 'ctr-two', 'projectId', 'containerId', 'snapshotKey', 'privateKey']) {
    assert.ok(!json.includes(leak), `leaked ${leak}`)
  }
})

test('output never names the runtime', () => {
  const d = deps({ persisted: { uuid: UUID_B, state: 'running', sshPort: 32002 } })
  assert.ok(!/docker|podman|container/i.test(JSON.stringify(listServersForDevice('me', d))))
})

test('saved server has no timer and reports its state', () => {
  const d = deps({ persisted: { uuid: UUID_B, state: 'stopped', sshPort: 32002, createdAt: 5 } })
  const [s] = listServersForDevice('me', d)
  assert.equal(s.kind, 'server')
  assert.equal(s.status, 'stopped')
  assert.equal(s.expiresAt, null)
  assert.equal(s.timeRemainingSeconds, null)
})

test('deleted saved server is not listed', () => {
  const d = deps({ persisted: { uuid: UUID_B, state: 'deleted', sshPort: 1 } })
  assert.equal(listServersForDevice('me', d).length, 0)
})

test('expired free lab reports expired', () => {
  const d = deps({ sessions: [{ uuid: UUID_A, deviceId: 'me', sshPort: 1, expiresAt: now - 1 }] })
  assert.equal(listServersForDevice('me', d)[0].status, 'expired')
})

test('deviceOwnsUuid: owner yes, other device no, blanks no', () => {
  const d = deps({ sessions: [{ uuid: UUID_A, deviceId: 'me', sshPort: 1, expiresAt: now + 1 }] })
  assert.equal(deviceOwnsUuid('me', UUID_A, d), true)
  assert.equal(deviceOwnsUuid('other', UUID_A, d), false)
  assert.equal(deviceOwnsUuid('', UUID_A, d), false)
  assert.equal(deviceOwnsUuid('me', '', d), false)
})
