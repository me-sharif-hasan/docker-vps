'use strict'

const fs = require('fs')
const path = require('path')
const { settings, saveSettings } = require('../../settings')
const { dataDir } = require('../platform/paths')
const { sessions } = require('../session-store')
const persistedStore = require('../persisted-lab-store')
const hostExec = require('./exec')
const hostsStore = require('./store')
const setupScript = require('./setup-script')
const health = require('./health')
const setup = require('./setup')
const { validateConnection } = hostsStore

// The IP Proxy: where lab traffic leaves from and the address users connect to.
//   mode    all  = every lab on an extra host leaves through the proxy
//           free = only free/temporary labs do; saved servers leave directly
//           open = no proxy: everything leaves directly
//   switch  prepare a second proxy machine, then move every extra host onto it.
// The MASTER is never touched here: its own tunnel/routing is set up by hand.

const MODES = ['all', 'free', 'open']
const MODE_NAME = { all: 'Proxy for everyone', free: 'Proxy for free servers only', open: 'No proxy (all open)' }
const WG_IFACE_RE = /^[a-z][a-z0-9_-]{0,14}$/
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/

function fail (message, statusCode = 400, extra = {}) { return Object.assign(new Error(message), { statusCode, ...extra }) }

const slaves = () => hostsStore.all().filter(h => h.trusted && (h.state === 'ready' || h.state === 'awaiting_oracle'))

// ── what a change will do to people (shown, and required to be confirmed) ────
function counts () {
  const onSlave = (r) => r.hostId && r.hostId !== 'local'
  const freeLabs = [...sessions.values()].filter(onSlave).length
  const saved = persistedStore.all().filter(r => onSlave(r) && r.state !== 'deleted').length
  return { hosts: slaves().length, freeLabs, savedServers: saved }
}

function modeImpact (mode) {
  if (!MODES.includes(mode)) throw fail('Unknown proxy mode')
  const from = settings.proxyMode
  const c = counts()
  const proxyIp = (settings.oracle && settings.oracle.publicIp) || 'the IP Proxy address'
  const warnings = [
    'This only affects the extra hosts. The master and its servers are not changed.',
    `${c.hosts} extra host(s), ${c.freeLabs} running free lab(s) and ${c.savedServers} saved server(s) are on extra hosts.`
  ]
  if (mode === from) warnings.push('This is already the current mode.')
  if (mode === 'open') {
    warnings.push(
      `EVERY lab and saved server on the extra hosts will leave from its own machine's public address, no longer from ${proxyIp}.`,
      'Anyone who allowed the proxy address on their own servers, firewalls or API keys will be refused, and the extra hosts\' real addresses become visible to whatever the labs connect to (their reputation and abuse reports land on those addresses).'
    )
  } else if (mode === 'free') {
    warnings.push(
      `Saved (paid) servers will leave from their own machine's public address instead of ${proxyIp}: their outgoing address CHANGES, and anything that allowed ${proxyIp} for them stops working.`,
      'Free labs that are already running keep their current path until they end; free labs started from now on leave through the proxy.'
    )
  } else {
    warnings.push(
      `Saved (paid) servers will start leaving through ${proxyIp}: their outgoing address CHANGES to ${proxyIp}.`,
      'Free labs that are already running keep going; the proxy covers all traffic from now on.'
    )
  }
  warnings.push('Open connections of running servers can reset at the moment the route changes. Inbound SSH to servers is not affected.')
  return { kind: 'mode', from, to: mode, ...c, warnings }
}

function switchImpact () {
  const cand = settings.proxyCandidate
  const c = counts()
  const oldIp = (settings.oracle && settings.oracle.publicIp) || '(not set)'
  const newIp = (cand && cand.publicIp) || '(not prepared)'
  return {
    kind: 'switch', from: oldIp, to: newIp, ...c,
    warnings: [
      `The public address of every server on the extra hosts changes from ${oldIp} to ${newIp}. Anyone who saved or bookmarked the old address in their own SSH client loses access to those servers until they use the new one. (The ServerKit app asks for the address each time, so app users follow automatically.)`,
      `The outgoing address of the labs changes from ${oldIp} to ${newIp}. Anything that allowed ${oldIp} stops working.`,
      `${c.freeLabs} running free lab(s) and ${c.savedServers} saved server(s) are on ${c.hosts} extra host(s): their connections drop while each host is re-pointed (a few seconds per host) and clients must reconnect.`,
      'Before you start, on the NEW proxy\'s cloud security list open the WireGuard UDP port and each host\'s TCP port block. Nothing can do that for you.',
      'The OLD proxy is not changed or switched off. The master is not moved: it keeps using the old proxy until you move it by hand, so keep the old proxy running.',
      'If any host fails to move, the hosts moved so far are put back on the old proxy automatically.'
    ]
  }
}

// ── mode: apply to every extra host ──────────────────────────────────────────
async function applyMode (mode, { confirm = false } = {}) {
  const impact = modeImpact(mode)
  if (confirm !== true) throw fail('Confirm that you understand the warnings first', 409, { impact })
  settings.proxyMode = mode
  saveSettings()
  const results = []
  for (const h of slaves()) {
    try {
      await hostExec.runScript(h, setupScript.egressScript({ tunnelIp: h.tunnelIp, mode }), { timeoutMs: 60_000 })
      hostsStore.patchInternal(h.hostId, { egressMode: mode })
      results.push({ hostId: h.hostId, name: h.name, ok: true })
    } catch (err) {
      results.push({ hostId: h.hostId, name: h.name, ok: false, error: String(err.stderr || err.message).trim().slice(-200) })
    }
  }
  try { await health.checkAll() } catch { /* the sweep will retry */ }
  return { mode, results, impact }
}

// ── the second proxy ─────────────────────────────────────────────────────────
function candidateHost (c) {
  return { hostId: 'proxy-candidate', name: 'New IP Proxy', address: c.address, sshUser: c.sshUser, sshPort: c.sshPort || 22, sshKeyPath: c.sshKeyPath, knownHostsFile: c.knownHostsFile }
}

function candidateView (c) {
  if (!c) return null
  const { pendingHostKey, ...rest } = c
  return { ...rest, trusted: !!c.knownHostsFile }
}

function saveCandidate (b) {
  const cur = settings.proxyCandidate || {}
  const addr = b.address ?? cur.address
  if (!IPV4_RE.test(addr || '')) throw fail('The new IP Proxy address must be an IPv4 address like 203.0.113.5: users will connect to it')
  const conn = validateConnection({ address: addr, sshUser: b.sshUser ?? cur.sshUser, sshPort: b.sshPort ?? cur.sshPort, sshKeyPath: b.sshKeyPath ?? cur.sshKeyPath })
  const iface = b.wgInterface ?? cur.wgInterface ?? 'wg0'
  if (!WG_IFACE_RE.test(iface)) throw fail('The interface name is not valid')
  const port = b.wgPort ?? cur.wgPort ?? 51820
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail('The WireGuard port must be 1-65535')
  if (conn.address === settings.oracle.address || conn.address === settings.oracle.publicIp) throw fail('That is the IP Proxy already in use: choose a different machine')
  const sameMachine = cur.address === conn.address && cur.sshPort === conn.sshPort
  settings.proxyCandidate = {
    ...conn, wgInterface: iface, wgPort: port, tunnelPrefix: settings.oracle.tunnelPrefix,
    knownHostsFile: sameMachine ? cur.knownHostsFile || '' : '', hostKeyFingerprint: sameMachine ? cur.hostKeyFingerprint || '' : '',
    pendingHostKey: '', pendingFingerprint: '',
    prepared: sameMachine && !!cur.prepared, wgPublicKey: sameMachine ? cur.wgPublicKey || '' : '', wgEndpoint: sameMachine ? cur.wgEndpoint || '' : '', publicIp: conn.address
  }
  saveSettings()
  return candidateView(settings.proxyCandidate)
}

function dropCandidate () { settings.proxyCandidate = null; saveSettings() }

async function candidateTrustFetch () {
  const c = settings.proxyCandidate
  if (!c) throw fail('Enter the new IP Proxy details first')
  const { line, fingerprint } = await setup.scanHostKey({ address: c.address, sshPort: c.sshPort || 22 })
  c.pendingHostKey = line; c.pendingFingerprint = fingerprint
  saveSettings()
  return { fingerprint }
}

function candidateTrustConfirm (fingerprint) {
  const c = settings.proxyCandidate
  if (!c || !c.pendingHostKey) throw fail('Fetch the new IP Proxy key first')
  if (fingerprint !== c.pendingFingerprint) throw fail('That fingerprint does not match the one the new IP Proxy presented')
  const file = path.join(dataDir(), 'hosts', 'proxy-candidate.known_hosts')
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, c.pendingHostKey + '\n', { mode: 0o600 })
  c.knownHostsFile = file; c.hostKeyFingerprint = c.pendingFingerprint
  c.pendingHostKey = ''; c.pendingFingerprint = ''
  saveSettings()
  return candidateView(c)
}

// ── jobs (one at a time; progress is polled) ─────────────────────────────────
let job = null
const newJob = (kind) => ({ jobId: `${kind}-${Date.now()}`, kind, state: 'running', startedAt: Date.now(), finishedAt: null, steps: [], log: [], error: null, settleMs: undefined })
const getJob = () => job
function begin (kind) {
  if (job && job.state === 'running') throw fail('Another IP Proxy job is already running', 409)
  for (const h of hostsStore.all()) { const j = setup.getJob(h.hostId); if (j && j.state === 'running') throw fail('A host setup is running: wait until it finishes', 409) }
  job = newJob(kind)
  return job
}

function startPrepare () {
  const c = settings.proxyCandidate
  if (!c) throw fail('Enter the new IP Proxy details first')
  if (!c.knownHostsFile) throw fail('Trust the new IP Proxy key first')
  const j = begin('prepare')
  runPrepare(j).catch(() => {})
  return j
}

async function runPrepare (j) {
  const c = settings.proxyCandidate
  try {
    const out = await setup.step(j, 'Prepare the new IP Proxy', async () => {
      const r = await hostExec.runScript(candidateHost(c), setupScript.proxyBootstrapScript({ wgInterface: c.wgInterface, tunnelPrefix: c.tunnelPrefix, wgPort: c.wgPort }), { onData: (d) => setup.say(j, d) })
      return r.stdout
    })
    const pub = /PROXY_PUB=(\S+)/.exec(out), port = /PROXY_PORT=(\d+)/.exec(out)
    if (!pub || !port) throw new Error('The new machine did not report its key')
    Object.assign(c, { wgPublicKey: pub[1], wgPort: Number(port[1]), wgEndpoint: `${c.address}:${port[1]}`, publicIp: c.address, prepared: true })
    saveSettings()
    setup.say(j, `Prepared. Now open UDP ${port[1]} (and later each host's TCP port block) in the cloud security list of ${c.address}.`)
    j.state = 'ok'
  } catch (err) {
    j.state = 'failed'; j.error = String(err.message || err).slice(0, 300)
  } finally { j.finishedAt = Date.now() }
}

function startSwitch ({ confirm = false } = {}) {
  const c = settings.proxyCandidate
  if (!c || !c.prepared) throw fail('Prepare the new IP Proxy first')
  if (!c.knownHostsFile) throw fail('Trust the new IP Proxy key first')
  const impact = switchImpact()
  if (confirm !== true) throw fail('Confirm that you understand the warnings first', 409, { impact })
  const j = begin('switch')
  runSwitch(j).catch(() => {})
  return j
}

const asOracle = (c) => ({ wgInterface: c.wgInterface, tunnelPrefix: c.tunnelPrefix, wgPublicKey: c.wgPublicKey, wgEndpoint: c.wgEndpoint })

async function runSwitch (j) {
  const cand = settings.proxyCandidate
  const old = { ...settings.oracle }
  const proxy = candidateHost(cand)
  const moved = []
  try {
    await setup.step(j, 'Check the new IP Proxy', async () => {
      await hostExec.runScript(proxy, 'wg show "' + cand.wgInterface + '" listen-port', { timeoutMs: 30_000 })
    })
    for (const h of slaves()) {
      if (!h.wgPublicKey) throw new Error(`${h.name} has no tunnel key yet: run Setup Hosting for it first`)
      try {
        await setup.step(j, `Move ${h.name}`, async () => {
          await hostExec.runScript(proxy, setupScript.oracleScript({ host: h, oracle: asOracle(cand) }), { onData: (d) => setup.say(j, d) })
          moved.push(h)
          await hostExec.runScript(h, setupScript.networkScript({ tunnelIp: h.tunnelIp, oracle: asOracle(cand), sshPort: h.sshPort, mode: settings.proxyMode }), { onData: (d) => setup.say(j, d) })
          await new Promise(r => setTimeout(r, j.settleMs ?? 8000))
          const probe = await health.checkHost(hostsStore.get(h.hostId))
          const bad = probe.checks.filter(c => c.level === 'fail' && ['tunnel', 'handshake', 'routing', 'proxy-mode', 'ssh'].includes(c.id))
          if (bad.length) throw new Error(bad.map(c => `${c.label}: ${c.detail || 'failed'}`).join('; '))
        })
      } catch (err) {
        setup.say(j, `Putting ${moved.length} host(s) back on the old IP Proxy...`)
        for (const m of moved) {
          try { await hostExec.runScript(m, setupScript.networkScript({ tunnelIp: m.tunnelIp, oracle: old, sshPort: m.sshPort, mode: settings.proxyMode }), { onData: (d) => setup.say(j, d) }) } catch (e) { setup.say(j, `COULD NOT put ${m.name} back: ${String(e.message).slice(0, 200)}. Run Setup Hosting on it.`) }
        }
        throw new Error(`${h.name}: ${err.message}. Everything was put back on the old IP Proxy.`)
      }
    }
    await setup.step(j, 'Make the new IP Proxy the active one', async () => {
      settings.proxyPrevious = old
      Object.assign(settings.oracle, {
        address: cand.address, sshUser: cand.sshUser, sshPort: cand.sshPort, sshKeyPath: cand.sshKeyPath, knownHostsFile: cand.knownHostsFile, hostKeyFingerprint: cand.hostKeyFingerprint,
        pendingHostKey: '', pendingFingerprint: '', wgInterface: cand.wgInterface, wgPublicKey: cand.wgPublicKey, wgEndpoint: cand.wgEndpoint, publicIp: cand.publicIp,
        tunnelPrefix: cand.tunnelPrefix, bastionTunnelIp: `${cand.tunnelPrefix}1`, autoConfigure: true
      })
      settings.proxyCandidate = null
      saveSettings()
    })
    setup.say(j, 'Done. The master was not moved and still uses the old IP Proxy.')
    j.state = 'ok'
    try { await health.checkAll() } catch { /* the sweep will retry */ }
  } catch (err) {
    j.state = 'failed'; j.error = String(err.message || err).slice(0, 400)
  } finally { j.finishedAt = Date.now() }
}

module.exports = { MODES, MODE_NAME, modeImpact, switchImpact, applyMode, saveCandidate, dropCandidate, candidateView, candidateTrustFetch, candidateTrustConfirm, startPrepare, startSwitch, getJob, counts, _reset: () => { job = null } }
