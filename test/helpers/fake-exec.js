'use strict'

const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const hostExec = require('../../lib/hosts/exec')

// Replaces child_process for lib/hosts/exec.js. `exec(cmd, args)` and
// `spawn(cmd, args, stdinText)` return what the pretend machine would answer.
function install ({ exec = () => ({ stdout: '' }), spawn = () => ({ stdout: '', code: 0 }) } = {}) {
  const calls = []
  hostExec._setImpl({
    execFile (cmd, args, opts, cb) {
      calls.push({ kind: 'exec', cmd, args })
      let r
      try { r = exec(cmd, args) || { stdout: '' } } catch (e) { const errOut = e.stderr || ''; return setImmediate(() => cb(e, '', errOut)) }
      setImmediate(() => cb(null, r.stdout ?? '', r.stderr ?? ''))
    },
    spawn (cmd, args) {
      const call = { kind: 'spawn', cmd, args, stdin: '' }
      calls.push(call)
      const child = new EventEmitter()
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough()
      child.kill = () => {}
      child.stdin.on('data', (d) => { call.stdin += d })
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        let r
        try { r = spawn(cmd, args, call.stdin) || { stdout: '', code: 0 } } catch (e) { r = { stdout: '', stderr: e.message, code: 1 } }
        if (r.stdout) child.stdout.write(r.stdout)
        if (r.stderr) child.stderr.write(r.stderr)
        child.stdout.end(); child.stderr.end()
        setImmediate(() => child.emit('close', r.code ?? 0))
      }
      child.stdin.on('finish', finish)
      // Children that never read stdin (export, save) finish on their own.
      const readsStdin = cmd === 'ssh-keygen' || /bash -s|'load'|'import'/.test(args.join(' ')) || args.includes('load') || args.includes('-s')
      if (!readsStdin) setImmediate(finish)
      return child
    }
  })
  return calls
}

const uninstall = () => hostExec._resetImpl()

const SLAVE = {
  hostId: 'h-test0001', name: 'Slave 1', address: '203.0.113.20', sshUser: 'ops', sshPort: 22,
  sshKeyPath: '/keys/slave1', knownHostsFile: '/data/hosts/h-test0001.known_hosts',
  trusted: true, enabled: true, state: 'ready', maxHosts: 5, tunnelIp: '10.200.0.10',
  portStart: 33001, portEnd: 34000, quota: true, cpuCount: 4, health: null
}

module.exports = { install, uninstall, SLAVE }
