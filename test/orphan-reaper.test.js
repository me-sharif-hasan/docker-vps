'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { reapOrphans, cutoffMs } = require('../lib/orphan-reaper')

const MIN = 60 * 1000
const NOW = 1_800_000_000_000
const settings = { freeSessionMinutes: 30, proSessionMinutes: 120 }
const u = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function run (containers, { tracked = [], failOn = [] } = {}) {
  const destroyed = []
  return reapOrphans({
    settings,
    now: () => NOW,
    listContainers: async () => containers,
    isTracked: (uuid) => tracked.includes(uuid),
    destroyByUuid: async (uuid) => {
      if (failOn.includes(uuid)) throw new Error('boom')
      destroyed.push(uuid)
    }
  }).then(r => ({ ...r, destroyed }))
}

test('cutoff is the longer of free and pro, never shorter', () => {
  assert.equal(cutoffMs(settings), 120 * MIN)
  assert.equal(cutoffMs({ freeSessionMinutes: 200, proSessionMinutes: 120 }), 200 * MIN)
  assert.equal(cutoffMs({}), 120 * MIN) // defaults
})

test('destroys an untracked container older than the cutoff', async () => {
  const r = await run([{ name: `lab-${u(1)}`, createdAtMs: NOW - 121 * MIN }])
  assert.deepEqual(r.destroyed, [u(1)])
  assert.deepEqual(r.reaped, [u(1)])
})

test('leaves a young orphan alone (a pro user may still be inside their session)', async () => {
  const r = await run([{ name: `lab-${u(2)}`, createdAtMs: NOW - 60 * MIN }])
  assert.deepEqual(r.destroyed, [])
  assert.equal(r.skipped, 1)
})

test('never touches a tracked container, however old', async () => {
  const r = await run([{ name: `lab-${u(3)}`, createdAtMs: NOW - 99999 * MIN }], { tracked: [u(3)] })
  assert.deepEqual(r.destroyed, [])
})

test('ignores containers that are not ours or have no usable age', async () => {
  const r = await run([
    { name: 'lab-not-a-uuid', createdAtMs: NOW - 99999 * MIN },
    { name: `other-${u(4)}`, createdAtMs: NOW - 99999 * MIN },
    { name: `lab-${u(5)}`, createdAtMs: NaN },
    { name: `lab-${u(6)}`, createdAtMs: 0 }
  ])
  assert.deepEqual(r.destroyed, [])
  assert.equal(r.skipped, 4)
})

test('one failing destroy does not stop the rest', async () => {
  const old = NOW - 500 * MIN
  const r = await run(
    [{ name: `lab-${u(7)}`, createdAtMs: old }, { name: `lab-${u(8)}`, createdAtMs: old }],
    { failOn: [u(7)] }
  )
  assert.deepEqual(r.destroyed, [u(8)])
  assert.equal(r.failed.length, 1)
  assert.equal(r.failed[0].uuid, u(7))
})

test('a failing podman listing is reported, never thrown', async () => {
  const r = await reapOrphans({
    settings, now: () => NOW, isTracked: () => false, destroyByUuid: async () => {},
    listContainers: async () => { throw new Error('podman down') }
  })
  assert.deepEqual(r.reaped, [])
})

test('caps how many are destroyed in one sweep', async () => {
  const many = Array.from({ length: 25 }, (_, i) => ({ name: `lab-${u(100 + i)}`, createdAtMs: NOW - 500 * MIN }))
  const r = await run(many)
  assert.equal(r.destroyed.length, 10)
})
