'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const hostExec = require('../lib/hosts/exec')
const { install, uninstall, SLAVE } = require('./helpers/fake-exec')

test.afterEach(uninstall)

test('on the master the commands are EXACTLY what the backend ran before multi-host', async () => {
  const calls = install()
  await hostExec.podman(['ps', '-a'])
  await hostExec.sudo(['ufw', 'status'])
  await hostExec.sudo(['xfs_quota', '-x', '-c', 'limit -p bhard=2g 61000', '/mnt/lab-storage'])
  assert.deepEqual(calls[0], { kind: 'exec', cmd: 'sudo', args: ['-i', '-u', 'labrunner', 'podman', 'ps', '-a'] })
  assert.deepEqual(calls[1], { kind: 'exec', cmd: 'sudo', args: ['ufw', 'status'] })
  assert.deepEqual(calls[2].args, ['xfs_quota', '-x', '-c', 'limit -p bhard=2g 61000', '/mnt/lab-storage'])
  const child = hostExec.spawnPodman(['export', 'abc'])
  assert.deepEqual([calls[3].cmd, calls[3].args], ['sudo', ['-i', '-u', 'labrunner', 'podman', 'export', 'abc']])
  child.stdout.resume()
})

test('on a slave the same commands go over ssh with a pinned host key, a dedicated key, no passwords', async () => {
  const calls = install()
  await hostExec.runOn(SLAVE, () => hostExec.podman(['stop', 'cid1']))
  const { cmd, args } = calls[0]
  assert.equal(cmd, 'ssh')
  const joined = args.join(' ')
  for (const must of ['-i /keys/slave1', '-p 22', 'BatchMode=yes', 'PasswordAuthentication=no', 'StrictHostKeyChecking=yes', 'UserKnownHostsFile=/data/hosts/h-test0001.known_hosts', 'IdentitiesOnly=yes', 'ClearAllForwardings=yes', 'ProxyCommand=none']) {
    assert.ok(joined.includes(must), must)
  }
  assert.equal(args.at(-2), 'ops@203.0.113.20')
  assert.equal(args.at(-1), "'sudo' '-i' '-u' 'labrunner' 'podman' 'stop' 'cid1'")
})

test('arguments cannot break out of the remote command (quoting)', async () => {
  const calls = install()
  await hostExec.runOn(SLAVE, () => hostExec.podman(['inspect', "x'; rm -rf / #", '$(reboot)', '`id`']))
  const remote = calls[0].args.at(-1)
  assert.ok(remote.includes("'x'\\''; rm -rf / #'"))
  assert.ok(remote.includes("'$(reboot)'") && remote.includes("'`id`'"))
  assert.equal(hostExec.shQuote("a'b"), "'a'\\''b'")
})

test('the current host follows the call through awaits, timers and nested calls, and does not leak', async () => {
  install()
  const seen = []
  const other = { ...SLAVE, hostId: 'h-other', address: '203.0.113.21' }
  await Promise.all([
    hostExec.runOn(SLAVE, async () => {
      await new Promise(r => setTimeout(r, 5))
      seen.push(['a', hostExec.currentHost().hostId])
      await hostExec.runOn(other, async () => seen.push(['inner', hostExec.currentHost().hostId]))
      seen.push(['a2', hostExec.currentHost().hostId])
    }),
    hostExec.runOn(other, async () => { await new Promise(r => setImmediate(r)); seen.push(['b', hostExec.currentHost().hostId]) })
  ])
  assert.deepEqual(seen.find(s => s[0] === 'a'), ['a', 'h-test0001'])
  assert.deepEqual(seen.find(s => s[0] === 'inner'), ['inner', 'h-other'])
  assert.deepEqual(seen.find(s => s[0] === 'a2'), ['a2', 'h-test0001'])
  assert.deepEqual(seen.find(s => s[0] === 'b'), ['b', 'h-other'])
  assert.equal(hostExec.currentHost().hostId, 'local')
})

test('a failing remote command rejects with its output attached', async () => {
  install({ exec: () => { const e = new Error('Command failed'); e.stderr = 'Permission denied (publickey)'; throw e } })
  await assert.rejects(hostExec.runOn(SLAVE, () => hostExec.podman(['ps'])), (e) => /Command failed/.test(e.message) && /publickey/.test(e.stderr))
})

test('runScript sends the script on stdin to `sudo bash -s` (remote over ssh, local direct)', async () => {
  const calls = install({ spawn: () => ({ stdout: 'ok\n', code: 0 }) })
  const r = await hostExec.runScript(SLAVE, 'echo hi')
  assert.equal(r.stdout, 'ok\n')
  assert.equal(calls[0].cmd, 'ssh'); assert.equal(calls[0].args.at(-1), 'sudo bash -s'); assert.equal(calls[0].stdin, 'echo hi')
  await hostExec.runScript(hostExec.LOCAL, 'echo local')
  assert.deepEqual([calls[1].cmd, calls[1].args], ['sudo', ['bash', '-s']])
})

test('runScript rejects with the exit code and output when the script fails', async () => {
  install({ spawn: () => ({ stdout: 'partial', stderr: 'boom', code: 3 }) })
  await assert.rejects(hostExec.runScript(SLAVE, 'false'), (e) => e.code === 3 && /boom/.test(e.stderr))
})

test('pipeFileInto streams a local file into the remote command', async () => {
  const f = path.join(os.tmpdir(), `pipe-${process.pid}.tar`)
  fs.writeFileSync(f, 'TARDATA')
  try {
    const calls = install({ spawn: () => ({ code: 0 }) })
    await hostExec.runOn(SLAVE, () => hostExec.pipeFileInto(f, ['-i', '-u', 'labrunner', 'podman', 'import', '-', 'tag']))
    assert.equal(calls[0].stdin, 'TARDATA')
    assert.ok(calls[0].args.at(-1).includes("'import' '-' 'tag'"))
  } finally { fs.rmSync(f, { force: true }) }
})

test('probeLocalPort asks the slave itself (loopback on the host), and is null for the master', async () => {
  const calls = install()
  assert.equal(await hostExec.runOn(SLAVE, () => hostExec.probeLocalPort(33005)), true)
  assert.ok(calls[0].args.at(-1).includes('/dev/tcp/127.0.0.1/33005'))
  assert.equal(await hostExec.probeLocalPort(33005), null)
  uninstall()
  install({ exec: () => { throw new Error('refused') } })
  assert.equal(await hostExec.runOn(SLAVE, () => hostExec.probeLocalPort(33005)), false)
})
