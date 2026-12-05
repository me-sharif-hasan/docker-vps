'use strict'

const podmanClient = require('../podman-client')
const hostExec = require('../hosts/exec')
const placement = require('../hosts/placement')
const persistedStore = require('../persisted-lab-store')
const { sessions } = require('../session-store')
const persistedLabs = require('../persisted-lab-lifecycle')
const keySync = require('./key-sync')
const serverUsage = require('./server-usage')

// Tools for fixing an owner's server from a support ticket. Every command run
// inside a server here is fixed: nothing from a request is ever put into one.

const PROBE = [
  'echo "disk=$(df -P / 2>/dev/null | awk \'NR==2{print $5}\')"',
  'echo "inodes=$(df -Pi / 2>/dev/null | awk \'NR==2{print $5}\')"',
  'echo "sshd=$(for p in /proc/[0-9]*; do cat $p/comm 2>/dev/null; done | grep -cx sshd)"',
  'echo "keys=$(grep -c . /home/labuser/.ssh/authorized_keys 2>/dev/null)"',
  'echo "load=$(cut -d\' \' -f1-3 /proc/loadavg)"',
  'for p in /proc/[0-9]*; do awk \'/^Name:/{n=$2} /^VmRSS:/{print "proc=" $2 " " n}\' $p/status 2>/dev/null; done | sort -t= -k2 -rn | head -5'
].join('\n')

function parseProbe (text) {
  const out = { processes: [] }
  for (const line of String(text).split('\n')) {
    const i = line.indexOf('=')
    if (i < 0) continue
    const key = line.slice(0, i); const value = line.slice(i + 1).trim()
    if (key === 'proc') {
      const [kb, ...name] = value.split(' ')
      out.processes.push({ name: name.join(' '), memMb: Math.round(Number(kb) / 1024) })
    } else out[key] = value
  }
  return out
}

const check = (name, level, detail) => ({ name, level, detail }) // level: ok | warn | bad

function percentCheck (name, value) {
  const n = parseInt(value, 10)
  if (!Number.isFinite(n)) return check(name, 'warn', 'Could not be read')
  return check(name, n >= 95 ? 'bad' : n >= 80 ? 'warn' : 'ok', `${n}% used`)
}

const recordFor = (uuid) => persistedStore.findByUuid(uuid) || sessions.get(uuid) || null

// server: the panel view of a server that belongs to the ticket's account.
async function diagnose (server, deps = {}) {
  const record = recordFor(server.uuid)
  if (!record) return { checks: [check('Server', 'bad', 'No record of this server')], processes: [] }
  const host = placement.hostForRecord(record)
  const onHost = (fn) => hostExec.runOn(host, fn)
  const name = `lab-${server.uuid}`
  const checks = [check('Recorded state', server.status === 'running' ? 'ok' : 'warn', server.status)]
  if (record.lastBackupError) checks.push(check('Last backup', 'bad', String(record.lastBackupError)))

  let state
  try {
    state = await onHost(() => podmanClient.containerState(name))
  } catch (err) {
    checks.push(check('Host', 'bad', 'The machine this server runs on did not answer'))
    return { checks, processes: [] }
  }
  checks.push(check('Container', state === 'running' ? 'ok' : 'bad', state))
  if (state !== 'running') return { checks, processes: [] }

  let processes = []
  try {
    const { stdout } = await onHost(() => podmanClient.podman(['exec', name, 'sh', '-c', PROBE]))
    const p = parseProbe(stdout)
    processes = p.processes
    checks.push(check('SSH service', Number(p.sshd) > 0 ? 'ok' : 'bad', Number(p.sshd) > 0 ? 'Running' : 'Not running. Restart the server.'))
    checks.push(check('SSH keys', Number(p.keys) > 0 ? 'ok' : 'bad', Number(p.keys) > 0 ? `${p.keys} in place` : 'None. Repair keys.'))
    checks.push(percentCheck('Disk', p.disk))
    checks.push(percentCheck('File slots (inodes)', p.inodes))
    if (p.load) checks.push(check('Load average (host-wide)', 'ok', p.load))
  } catch (err) {
    checks.push(check('Inside the server', 'bad', 'Commands cannot be run in it. Restart the server.'))
  }

  try {
    const u = await serverUsage.usageFor({ ...server, status: 'running' }, deps.usage)
    const mem = u.memLimitMb ? Math.round(u.memUsedMb / u.memLimitMb * 100) : 0
    checks.push(check('Memory', mem >= 95 ? 'bad' : mem >= 85 ? 'warn' : 'ok', `${u.memUsedMb} of ${u.memLimitMb} MB`))
    checks.push(check('CPU', u.cpuPercent >= 95 ? 'warn' : 'ok', `${u.cpuPercent}% of its share`))
  } catch (err) {
    checks.push(check('Usage', 'warn', 'Could not be read'))
  }
  return { checks, processes }
}

// Repairs available on a saved server. None of them erases anything.
const FIXES = {
  start: { label: 'started your server', run: (uuid) => persistedLabs.startServer(uuid) },
  restart: { label: 'restarted your server', run: (uuid) => persistedLabs.restartServer(uuid) },
  stop: { label: 'stopped your server', run: (uuid) => persistedLabs.stopPersistedLab(uuid) },
  'repair-keys': {
    label: 'repaired the SSH keys on your server',
    run: async (uuid) => {
      const record = persistedStore.findByUuid(uuid)
      if (record.state !== 'running') throw new Error('Start the server first')
      await persistedLabs.withServerLock(uuid, () => keySync.applyAuthorizedKeys(record))
    }
  },
  backup: { label: 'saved a backup of your server', run: (uuid) => persistedLabs.backupNow(uuid) }
}

async function fix (uuid, action, fixes = FIXES) {
  const f = Object.prototype.hasOwnProperty.call(fixes, action) ? fixes[action] : null
  if (!f) throw new Error('Unknown repair')
  if (!persistedStore.findByUuid(uuid)) throw new Error('Repairs are only for saved App Servers')
  await f.run(uuid)
  return f.label
}

module.exports = { diagnose, parseProbe, fix, FIXES, PROBE }
