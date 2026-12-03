'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { usedProjectIds, nextProjectId, reserveProjectId } = require('../lib/disk-quota')
const { PROJECT_ID_BASE, MAX_CONCURRENT } = require('../lib/constants')

test.afterEach(() => {
  usedProjectIds.clear()
})

test('nextProjectId hands out sequential ids starting at the base', () => {
  assert.equal(nextProjectId(), PROJECT_ID_BASE)
  assert.equal(nextProjectId(), PROJECT_ID_BASE + 1)
  assert.equal(nextProjectId(), PROJECT_ID_BASE + 2)
})

test('nextProjectId reuses an id freed by the caller (usedProjectIds.delete)', () => {
  const first = nextProjectId()
  const second = nextProjectId()
  usedProjectIds.delete(first)
  assert.equal(nextProjectId(), first)
  assert.notEqual(second, first)
})

test('nextProjectId pool is far larger than the concurrent-lab cap (saved servers keep ids)', () => {
  const ids = new Set()
  for (let i = 0; i < MAX_CONCURRENT * 10; i++) ids.add(nextProjectId())
  assert.equal(ids.size, MAX_CONCURRENT * 10)
})

test('nextProjectId throws once the whole pool is exhausted', () => {
  assert.throws(() => { for (let i = 0; i < 6000; i++) nextProjectId() }, /No available disk-quota project ids/)
})

test('reserveProjectId makes nextProjectId skip that id (restart recovery)', () => {
  const first = nextProjectId()
  usedProjectIds.delete(first)
  reserveProjectId(first)
  assert.notEqual(nextProjectId(), first)
})
