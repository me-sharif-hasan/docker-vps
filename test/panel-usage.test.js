'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const serverUsage = require('../lib/platform/server-usage')

const stats = { cpu_percent: '50.00%', mem_usage: '256MB / 1.074GB', net_io: '1.5kB / 2MB', pids: '12' }
const server = { uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'running', limits: { cpuCores: 2 } }

test('usage is reported against what the server is allowed to use', () => {
  const u = serverUsage.parseStats(stats, server.limits)
  assert.equal(u.cpuPercent, 25)
  assert.equal(u.processes, 12)
  assert.equal(u.netInBytes, 1536)
  assert.ok(u.memUsedMb > 200 && u.memLimitMb > 1000)
  assert.deepEqual(Object.keys(u).sort(), ['cpuPercent', 'memLimitMb', 'memUsedMb', 'netInBytes', 'netOutBytes', 'processes'])
})

test('a stopped server is never measured', async () => {
  serverUsage._reset()
  const read = () => { throw new Error('should not run') }
  assert.deepEqual(await serverUsage.usageFor({ ...server, status: 'stopped' }, { read }), { running: false })
})

test('readings are shared for a few seconds and a failure is not remembered', async () => {
  serverUsage._reset()
  let calls = 0
  let clock = 1000
  const deps = { read: async () => { calls++; if (calls === 1) throw new Error('boom'); return stats }, now: () => clock }
  await assert.rejects(serverUsage.usageFor(server, deps), /boom/)
  await serverUsage.usageFor(server, deps)
  await serverUsage.usageFor(server, deps)
  assert.equal(calls, 2)
  clock += 5000
  await serverUsage.usageFor(server, deps)
  assert.equal(calls, 3)
})
