'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const os = require('os')

const { settings } = require('../settings')
const capacity = require('../lib/hosts/capacity')
const placement = require('../lib/hosts/placement')
const { LOCAL } = require('../lib/hosts/exec')

const SLAVE = { hostId: 'h-1', cpuCount: 4, memTotalMb: 8000 }

test('a machine must have the cores, and RAM up to the oversell factor', () => {
  settings.ramOversell = 2
  assert.equal(capacity.fits(SLAVE, { cpuCores: 2, memoryMb: 1024 }), true)
  assert.equal(capacity.fits(SLAVE, { cpuCores: 5, memoryMb: 1024 }), false)
  assert.equal(capacity.fits(SLAVE, { cpuCores: 1, memoryMb: 1024 }, 15000), false)
})

test('a machine of unknown size is never counted as fitting', () => {
  assert.equal(capacity.fits({ hostId: 'h-2' }, { cpuCores: 0.5, memoryMb: 64 }), false)
})

test('a server no machine can hold is refused with the capacity message', () => {
  settings.hostsEnabled = false
  const huge = { cpuCores: os.cpus().length + 1, memoryMb: 64 }
  assert.equal(placement.freeSlots(huge), 0)
  assert.equal(placement.anyHostFits(huge), false)
  assert.throws(() => placement.pickHost(Date.now(), { need: huge }), /Maximum concurrent capacity reached/)
  assert.equal(placement.pickHost(Date.now(), { need: { cpuCores: 0.5, memoryMb: 64 } }), LOCAL)
})

test('subscribers who have not created a server still hold the room', () => {
  const lifecycle = require('../lib/persisted-lab-lifecycle')
  settings.applyPlanLimits = true
  settings.subscriberDeviceIds = []
  assert.equal(lifecycle.canSellServer(), true)
  settings.subscriberDeviceIds = Array.from({ length: 100000 }, (_, i) => `waiting-${i}`)
  assert.equal(lifecycle.canSellServer(), false)
  settings.subscriberDeviceIds = []
})
