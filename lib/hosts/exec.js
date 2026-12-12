'use strict'

const { AsyncLocalStorage } = require('async_hooks')
const childProcess = require('child_process')
const fs = require('fs')
const { RUNNER_USER, MB } = require('../constants')

// Which machine a host-level command runs on.
//
// Every call into the host (podman, xfs_quota, ufw, iptables) goes through
// this module. The "current host" is carried in an AsyncLocalStorage so the
// 30-odd existing call sites did not have to grow a parameter: code that works
// on a given server wraps itself in runOn(host, fn) and everything beneath it,
// across awaits, targets that machine. With no wrapper the host is the master
// (this machine) and the commands are EXACTLY the ones the backend ran before
// multi-host existed - same argv, same `sudo`.
//
// Remote hosts are reached over SSH with a dedicated key and a host key pinned
// when the admin trusted the host. Nothing from a request ever reaches a shell
// unquoted: arguments are single-quoted by shQuote and the SSH destination is
// validated before a host can be stored (see store.js).

const als = new AsyncLocalStorage()
const LOCAL = Object.freeze({ hostId: 'local', name: 'Master', local: true })

// Swappable in tests; production uses the real child_process.
const impl = { execFile: childProcess.execFile, spawn: childProcess.spawn }
function _setImpl (overrides) { Object.assign(impl, overrides) }
function _resetImpl () { impl.execFile = childProcess.execFile; impl.spawn = childProcess.spawn }

const execFileAsync = (cmd, args, opts) => new Promise((resolve, reject) => {
  impl.execFile(cmd, args, opts, (err, stdout, stderr) => {
    if (err) { err.stdout = stdout; err.stderr = stderr; return reject(err) }
    resolve({ stdout, stderr })
  })
})

function currentHost () { return als.getStore() || LOCAL }
function isLocal (host = currentHost()) { return !host || host.local === true || host.hostId === 'local' }
function runOn (host, fn) { return als.run(host || LOCAL, fn) }

function shQuote (value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

const SSH_OPTIONS = (host) => [
  '-i', host.sshKeyPath,
  '-p', String(host.sshPort || 22),
  '-o', 'BatchMode=yes',
  '-o', 'IdentitiesOnly=yes',
  '-o', 'PasswordAuthentication=no',
  '-o', 'StrictHostKeyChecking=yes',
  '-o', `UserKnownHostsFile=${host.knownHostsFile}`,
  '-o', 'ConnectTimeout=8',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=4',
  '-o', 'ProxyCommand=none',
  '-o', 'ClearAllForwardings=yes'
]

// The argv for one command on one host: [binary, args].
function commandFor (host, argv) {
  if (isLocal(host)) return ['sudo', argv]
  const remote = ['sudo', ...argv].map(shQuote).join(' ')
  return ['ssh', [...SSH_OPTIONS(host), `${host.sshUser}@${host.address}`, remote]]
}

// A command that needs no sudo (a plain shell test) - used for probes.
function plainCommandFor (host, argv) {
  if (isLocal(host)) return [argv[0], argv.slice(1)]
  return ['ssh', [...SSH_OPTIONS(host), `${host.sshUser}@${host.address}`, argv.map(shQuote).join(' ')]]
}

const MAX_BUFFER = 10 * MB

// `sudo <argv>` on the current host.
function sudo (argv, opts = {}) {
  const [cmd, args] = commandFor(currentHost(), argv)
  return execFileAsync(cmd, args, { maxBuffer: MAX_BUFFER, ...opts })
}

// `sudo -i -u labrunner podman <args>` on the current host.
function podman (args, opts) {
  return sudo(['-i', '-u', RUNNER_USER, 'podman', ...args], opts)
}

function spawnSudo (argv, spawnOpts) {
  const [cmd, args] = commandFor(currentHost(), argv)
  return impl.spawn(cmd, args, spawnOpts)
}

function spawnPodman (args, spawnOpts) {
  return spawnSudo(['-i', '-u', RUNNER_USER, 'podman', ...args], spawnOpts)
}

// Runs a plain command on a specific host without changing the current one.
function run_on (host, argv, opts = {}) {
  const [cmd, args] = plainCommandFor(host, argv)
  return execFileAsync(cmd, args, { maxBuffer: MAX_BUFFER, ...opts })
}

// A local, non-sudo child process (ssh-keygen).
function spawnPlain (cmd, args, opts) { return impl.spawn(cmd, args, opts) }

// Runs a command with NO sudo on the current host (probes, `uname`, ...).
function run (argv, opts = {}) {
  const [cmd, args] = plainCommandFor(currentHost(), argv)
  return execFileAsync(cmd, args, { maxBuffer: MAX_BUFFER, ...opts })
}

// Runs a script on a given host through `bash -s`, script on stdin. Used by
// setup, where the script is ours (never user input). Returns { stdout, stderr }.
// `asRoot: false` runs it as the connecting user (health checks: they only use
// the few `sudo -n` commands the narrow sudoers file allows).
function runScript (host, script, { timeoutMs = 10 * 60 * 1000, onData, asRoot = true } = {}) {
  return new Promise((resolve, reject) => {
    const shell = asRoot ? 'sudo bash -s' : 'bash -s'
    const [cmd, args] = isLocal(host)
      ? (asRoot ? ['sudo', ['bash', '-s']] : ['bash', ['-s']])
      : ['ssh', [...SSH_OPTIONS(host), `${host.sshUser}@${host.address}`, shell]]
    const child = impl.spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''; let stderr = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Timed out')) }, timeoutMs)
    child.stdout.on('data', (d) => { stdout += d; if (onData) onData(String(d)) })
    child.stderr.on('data', (d) => { stderr += d; if (onData) onData(String(d)) })
    child.on('error', (err) => { clearTimeout(timer); reject(err) })
    // The far end can hang up while we are still writing; 'close' reports why.
    child.stdin.on('error', () => {})
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve({ stdout, stderr })
      else { const e = new Error(`Script exited with code ${code}`); e.stdout = stdout; e.stderr = stderr; e.code = code; reject(e) }
    })
    child.stdin.end(script)
  })
}

// Is something listening on 127.0.0.1:port ON THE HOST? (The published port
// binds there; the firewall only lets IP Proxy in from outside, so the master
// must ask the host itself rather than dial the tunnel address.)
async function probeLocalPort (port) {
  const host = currentHost()
  if (isLocal(host)) return null // callers use a direct socket for the master
  try {
    await run(['bash', '-c', `exec 3<>/dev/tcp/127.0.0.1/${Number(port)}`], { timeout: 6000 })
    return true
  } catch { return false }
}

// Streams a local file into a command on the current host (podman import on a
// slave: the tar was downloaded to the master).
function pipeFileInto (filePath, argv) {
  return pipeStreamInto(fs.createReadStream(filePath), argv)
}

// The same for any stream. If the stream fails, so does the command.
function pipeStreamInto (input, argv) {
  const [cmd, args] = commandFor(currentHost(), argv)
  return new Promise((resolve, reject) => {
    const child = impl.spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''; let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', reject)
    child.stdin.on('error', () => {})
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr })
      else { const e = new Error(`Command exited with code ${code}: ${stderr.trim().slice(-300)}`); e.stderr = stderr; reject(e) }
    })
    input.on('error', (err) => { child.kill('SIGKILL'); reject(err) })
    input.pipe(child.stdin)
  })
}

module.exports = {
  LOCAL, currentHost, isLocal, runOn, shQuote, commandFor, plainCommandFor,
  sudo, podman, spawnSudo, spawnPodman, run, run_on, spawnPlain, runScript, probeLocalPort, pipeFileInto, pipeStreamInto,
  execFileAsync, SSH_OPTIONS, _setImpl, _resetImpl
}
