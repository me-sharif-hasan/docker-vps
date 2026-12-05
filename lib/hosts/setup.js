'use strict'

const fs = require('fs')
const path = require('path')
const os = require('os')
const { settings, saveSettings } = require('../../settings')
const { dataDir } = require('../platform/paths')
const hostExec = require('./exec')
const hostsStore = require('./store')
const setupScript = require('./setup-script')
const health = require('./health')
const { IMAGE_NAME } = require('../constants')
const { buildImageIfNeeded } = require('../podman-client')
const { ensureEgressBlockRules } = require('../../firewall-egress')

// "Setup Hosting": prepares a new machine end to end and reports each step.
// One job per host at a time. Everything here is idempotent, so a failed run
// is fixed by correcting the cause and pressing the button again.

const jobs = new Map() // hostId -> job
const MAX_LOG = 400

function fail (message, statusCode = 400) { return Object.assign(new Error(message), { statusCode }) }

// ── trusting the host's SSH key (done once, by a person) ────────────────────
// ssh-keyscan reads whatever key the machine at that address presents; the
// admin compares the fingerprint with the one they know and confirms it. After
// that the connection only ever succeeds against exactly that key.
async function scanHostKey (host) {
  const { stdout } = await hostExec.execFileAsync('ssh-keyscan', ['-T', '8', '-p', String(host.sshPort), '-t', 'ed25519,ecdsa,rsa', host.address], { timeout: 15000 })
  const lines = stdout.split('\n').filter(l => l && !l.startsWith('#'))
  if (lines.length === 0) throw fail('The host did not answer. Check the address and port.')
  // Prefer ed25519 when offered.
  const line = lines.find(l => l.includes('ssh-ed25519')) || lines[0]
  const fingerprint = await fingerprintOf(line)
  return { line, fingerprint }
}

function fingerprintOf (knownHostsLine) {
  return new Promise((resolve, reject) => {
    const child = hostExec.spawnPlain('ssh-keygen', ['-lf', '-'])
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.on('error', reject)
    child.on('close', () => {
      const m = /(SHA256:\S+)/.exec(out)
      m ? resolve(m[1]) : reject(fail('Could not read the host key'))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(knownHostsLine + '\n')
  })
}

async function proposeTrust (hostId) {
  const host = hostsStore.get(hostId)
  if (!host) throw fail('Host not found', 404)
  const { line, fingerprint } = await scanHostKey(host)
  hostsStore.patchInternal(hostId, { pendingHostKey: line, pendingFingerprint: fingerprint })
  return { fingerprint }
}

function confirmTrust (hostId, fingerprint) {
  const host = hostsStore.get(hostId)
  if (!host) throw fail('Host not found', 404)
  if (!host.pendingHostKey || !host.pendingFingerprint) throw fail('Fetch the host key first')
  if (fingerprint !== host.pendingFingerprint) throw fail('That fingerprint does not match the one the host presented')
  fs.writeFileSync(host.knownHostsFile, host.pendingHostKey + '\n', { mode: 0o600 })
  return hostsStore.patchInternal(hostId, { trusted: true, hostKeyFingerprint: host.pendingFingerprint, pendingHostKey: null, pendingFingerprint: null, state: host.state === 'new' ? 'trusted' : host.state })
}

// Same flow for IP Proxy (used only by the optional automatic IP Proxy step).
async function proposeOracleTrust () {
  const o = settings.oracle
  if (!o.address) throw fail('Set the IP Proxy address first')
  const { line, fingerprint } = await scanHostKey({ address: o.address, sshPort: o.sshPort || 22 })
  o.pendingHostKey = line; o.pendingFingerprint = fingerprint
  saveSettings()
  return { fingerprint }
}

function confirmOracleTrust (fingerprint) {
  const o = settings.oracle
  if (!o.pendingHostKey || fingerprint !== o.pendingFingerprint) throw fail('That fingerprint does not match the one IP Proxy presented')
  const file = path.join(dataDir(), 'hosts', 'oracle.known_hosts')
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, o.pendingHostKey + '\n', { mode: 0o600 })
  o.knownHostsFile = file; o.hostKeyFingerprint = o.pendingFingerprint
  o.pendingHostKey = ''; o.pendingFingerprint = ''
  saveSettings()
  return { fingerprint: o.hostKeyFingerprint }
}

// ── the job ─────────────────────────────────────────────────────────────────
function newJob (hostId) {
  return { jobId: `${hostId}-${Date.now()}`, hostId, state: 'running', startedAt: Date.now(), finishedAt: null, steps: [], log: [], oracleCommands: null, error: null }
}

function say (job, text) {
  for (const line of String(text).split('\n')) if (line.trim()) job.log.push(line.slice(0, 500))
  if (job.log.length > MAX_LOG) job.log.splice(0, job.log.length - MAX_LOG)
}

async function step (job, name, fn) {
  const s = { name, state: 'running', startedAt: Date.now() }
  job.steps.push(s)
  try {
    const r = await fn()
    s.state = 'ok'
    return r
  } catch (err) {
    s.state = 'failed'
    s.error = String(err.message || err).slice(0, 300)
    say(job, `FAILED ${name}: ${s.error}`)
    if (err.stderr) say(job, String(err.stderr).slice(-600))
    throw err
  } finally { s.finishedAt = Date.now() }
}

// Copies the lab image from the master to the host: save | ssh load.
const COPY_TIMEOUT_MS = 30 * 60 * 1000
async function copyImage (host) {
  await buildImageIfNeeded() // master builds it if it never has
  const src = hostExec.runOn(hostExec.LOCAL, () => hostExec.spawnPodman(['save', IMAGE_NAME]))
  const dst = hostExec.runOn(host, () => hostExec.spawnPodman(['load']))
  const ended = (child, what) => new Promise((resolve, reject) => {
    let err = ''
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000) })
    child.on('error', reject)
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`${what} failed (${code}): ${err.trim().slice(-300)}`)))
  })
  // Either side can die mid-stream: swallow the pipe errors, the exit codes tell.
  src.stdout.on('error', () => {}); dst.stdin.on('error', () => {})
  const stop = () => { src.kill('SIGKILL'); dst.kill('SIGKILL') }
  const timer = setTimeout(stop, COPY_TIMEOUT_MS)
  const done = Promise.all([ended(dst, 'image load'), ended(src, 'image save')])
  src.stdout.pipe(dst.stdin)
  try { await done } catch (err) { stop(); throw err } finally { clearTimeout(timer) }
}

// The CPU type the lab image is built for (the master's).
const masterArch = () => ({ x64: 'x86_64', arm64: 'aarch64' })[os.arch()] || null

// The master's own key for logging in to new machines. Made on first use.
async function managedKey () {
  const dir = path.join(dataDir(), 'hosts')
  const file = path.join(dir, 'master_ed25519')
  if (!fs.existsSync(file)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    await hostExec.execFileAsync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'serverkit-master', '-f', file], { timeout: 15000 })
  }
  return { path: file, publicKey: fs.readFileSync(`${file}.pub`, 'utf8').trim() }
}

async function bootstrap () {
  const key = await managedKey()
  return { sshUser: setupScript.ADMIN_USER, publicKey: key.publicKey, script: setupScript.bootstrapScript({ publicKey: key.publicKey }) }
}

function oracleReady () {
  const o = settings.oracle || {}
  return !!(o.wgPublicKey && o.wgEndpoint && o.wgInterface && o.tunnelPrefix)
}

async function run (job, hostId) {
  let host = hostsStore.get(hostId)
  const o = settings.oracle
  try {
    await step(job, 'Check the connection', async () => {
      if (!host.trusted) throw fail('Trust the host key first')
      if (!oracleReady()) throw fail('Fill in the IP Proxy settings first (WireGuard public key and endpoint)')
      const { stdout } = await hostExec.run_on(host, ['id', '-un'])
      say(job, `connected as ${stdout.trim()}`)
    })

    await step(job, 'Install software and prepare the machine', async () => {
      await hostExec.runScript(host, setupScript.systemScript({ quota: host.quota !== false, diskGb: host.diskGb, arch: masterArch() }), { onData: (d) => say(job, d), timeoutMs: 30 * 60 * 1000 })
    })

    await step(job, 'Copy the lab image', () => copyImage(host))

    const pub = await step(job, 'Create the tunnel key', async () => {
      const { stdout } = await hostExec.runScript(host, setupScript.wgKeyScript(), { onData: () => {} })
      const m = /WGPUB=(\S+)/.exec(stdout)
      if (!m) throw new Error('The host did not return a tunnel key')
      return m[1]
    })
    host = hostsStore.patchInternal(hostId, { wgPublicKey: pub })

    await step(job, 'Register the host on IP Proxy', async () => {
      const script = setupScript.oracleScript({ host, oracle: o })
      job.oracleCommands = script
      if (!o.autoConfigure) { say(job, 'Not run automatically: review and run the commands shown on IP Proxy.'); return }
      await runOnOracle(script, job)
    })

    await step(job, 'Connect the tunnel and set the firewall', async () => {
      await hostExec.runScript(host, setupScript.networkScript({ tunnelIp: host.tunnelIp, oracle: o, sshPort: host.sshPort, mode: settings.proxyMode || 'all' }), { onData: (d) => say(job, d) })
    })

    await step(job, 'Block abuse ports for lab traffic', () => hostExec.runOn(host, ensureEgressBlockRules))

    const result = await step(job, 'Check everything', async () => {
      await new Promise(r => setTimeout(r, job.settleMs ?? 8000)) // let the first handshake happen
      return health.checkHost(hostsStore.get(hostId))
    })

    const handshakeOnly = result.status === 'red' && result.checks.filter(c => c.level === 'fail').every(c => ['handshake', 'egress-ip', 'tunnel'].includes(c.id))
    if (result.status !== 'red') {
      hostsStore.patchInternal(hostId, { state: 'ready', egressMode: settings.proxyMode || 'all', lastSetup: { at: Date.now(), ok: true } })
      job.state = 'ok'
    } else if (handshakeOnly && !o.autoConfigure) {
      hostsStore.patchInternal(hostId, { state: 'awaiting_oracle', lastSetup: { at: Date.now(), ok: false, note: 'waiting for the IP Proxy commands' } })
      job.state = 'needs_oracle'
    } else {
      throw new Error(`Some checks failed: ${result.checks.filter(c => c.level === 'fail').map(c => c.label).join(', ')}`)
    }
  } catch (err) {
    job.state = 'failed'
    job.error = String(err.message || err).slice(0, 300)
    hostsStore.patchInternal(hostId, { state: 'setup_failed', lastSetup: { at: Date.now(), ok: false, error: job.error } })
  } finally {
    job.finishedAt = Date.now()
  }
}

// Optional: run the IP Proxy commands over SSH (only when the admin turned
// autoConfigure on AND trusted IP Proxy's key).
async function runOnOracle (script, job) {
  const o = settings.oracle
  if (!o.address || !o.sshUser || !o.sshKeyPath || !o.knownHostsFile) throw fail('IP Proxy SSH access is not fully set up')
  const oracleHost = { hostId: 'oracle', name: 'IP Proxy', address: o.address, sshUser: o.sshUser, sshPort: o.sshPort || 22, sshKeyPath: o.sshKeyPath, knownHostsFile: o.knownHostsFile }
  await hostExec.runScript(oracleHost, script, { onData: (d) => say(job, d) })
}

function startSetup (hostId) {
  const host = hostsStore.get(hostId)
  if (!host) throw fail('Host not found', 404)
  const running = jobs.get(hostId)
  if (running && running.state === 'running') throw fail('Setup is already running for this host', 409)
  const job = newJob(hostId)
  jobs.set(hostId, job)
  hostsStore.patchInternal(hostId, { state: 'setting_up', enabled: false })
  run(job, hostId) // runs in this process; the caller polls getJob
  return job
}

const getJob = (hostId) => jobs.get(hostId) || null

module.exports = { bootstrap, managedKey, scanHostKey, say, step, proposeTrust, confirmTrust, proposeOracleTrust, confirmOracleTrust, startSetup, getJob, run, newJob, copyImage, oracleReady, _jobs: jobs }
