'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const hostExec = require('../lib/hosts/exec')
const { install, uninstall, SLAVE } = require('./helpers/fake-exec')
const podmanClient = require('../lib/podman-client')
const { MB } = require('../lib/constants')

test.afterEach(uninstall)

const KEY = 'ssh-ed25519 AAAA test'
const isDiskProbe = (args) => args.join(' ').includes('lsblk')
const isRun = (args) => args.includes('run')
const flag = (args, name) => args[args.indexOf(name) + 1]

test('a new lab gets read and write caps on the whole system disk', async () => {
  const calls = install({ exec: (cmd, args) => (isDiskProbe(args) ? { stdout: '/dev/sda\n' } : { stdout: 'cid1\n' }) })
  await hostExec.runOn(SLAVE, () => podmanClient.createContainer('aaaa0001', KEY, 32001))
  const run = calls.find((c) => c.kind === 'exec' && c.args.join(' ').includes("'run'"))
  assert.ok(run, 'podman run was issued')
  const text = run.args.at(-1)
  assert.ok(text.includes("'--device-read-bps' '/dev/sda:" + 60 * MB + "'"), text)
  assert.ok(text.includes("'--device-write-bps' '/dev/sda:" + 40 * MB + "'"), text)
})

test('when the disk cannot be found the lab is still created, without caps', async () => {
  const host = { ...SLAVE, hostId: 'h-nodisk001' }
  const calls = install({ exec: (cmd, args) => { if (isDiskProbe(args)) throw new Error('lsblk: not found'); return { stdout: 'cid2\n' } } })
  const id = await hostExec.runOn(host, () => podmanClient.createContainer('aaaa0002', KEY, 32002))
  assert.equal(id, 'cid2')
  const run = calls.find((c) => c.args.join(' ').includes("'run'"))
  assert.ok(!run.args.at(-1).includes('bps'))
})

test('if podman rejects the caps, the lab is retried once without them and the host is remembered', async () => {
  const host = { ...SLAVE, hostId: 'h-rejects01' }
  let runs = 0
  const calls = install({
    exec: (cmd, args) => {
      const joined = args.join(' ')
      if (isDiskProbe(args)) return { stdout: '/dev/vda\n' }
      if (joined.includes("'run'")) {
        runs++
        if (joined.includes('bps')) { const e = new Error('Command failed'); e.stderr = 'Error: writing io.max: invalid argument'; throw e }
        return { stdout: 'cid3\n' }
      }
      return { stdout: '' }
    }
  })
  const first = await hostExec.runOn(host, () => podmanClient.createContainer('aaaa0003', KEY, 32003))
  assert.equal(first, 'cid3')
  assert.equal(runs, 2)
  assert.ok(calls.some((c) => c.args.join(' ').includes("'rm' '-f' 'lab-aaaa0003'")), 'half-made container removed')
  const second = await hostExec.runOn(host, () => podmanClient.createContainer('aaaa0004', KEY, 32004))
  assert.equal(second, 'cid3')
  assert.equal(runs, 3, 'later labs on that host do not even try the caps')
})

test('an unrelated podman error is not swallowed or retried', async () => {
  const host = { ...SLAVE, hostId: 'h-portbusy1' }
  let runs = 0
  install({
    exec: (cmd, args) => {
      if (isDiskProbe(args)) return { stdout: '/dev/sdb\n' }
      if (args.join(' ').includes("'run'")) { runs++; const e = new Error('Command failed'); e.stderr = 'Error: port 32005 is already in use'; throw e }
      return { stdout: '' }
    }
  })
  await assert.rejects(hostExec.runOn(host, () => podmanClient.createContainer('aaaa0005', KEY, 32005)), /already in use|Command failed/)
  assert.equal(runs, 1)
})

test('saved servers get a small swap (memory plus 12.5%), free labs keep the built-in limits', () => {
  const lifecycle = require('../lib/persisted-lab-lifecycle')
  const src = require('node:fs').readFileSync(require.resolve('../lib/persisted-lab-lifecycle'), 'utf8')
  assert.ok(src.includes('plan.memoryMb * 1.125'))
  assert.ok(typeof lifecycle === 'object')
  const { CONTAINER_MEMORY_LIMIT, CONTAINER_MEMORY_SWAP } = require('../lib/constants')
  assert.equal(CONTAINER_MEMORY_LIMIT, 200 * MB)
  assert.equal(CONTAINER_MEMORY_SWAP, 300 * MB)
})
