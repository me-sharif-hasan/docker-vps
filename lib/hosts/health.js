'use strict'

const { settings } = require('../../settings')
const hostExec = require('./exec')
const hostsStore = require('./store')
const setupScript = require('./setup-script')

// Is a host fit to run labs? One read-only script per host (a single SSH
// connection), parsed into named checks. Overall status is the worst check:
//   green  everything passes
//   amber  works, but needs attention (low disk, probes not yet run)
//   red    cannot safely host new servers

const WG_STALE_SECONDS = 180 // keepalive is 25 s; three minutes silent means the tunnel is down

function parseFacts (output) {
  const facts = {}
  for (const line of String(output || '').split('\n')) {
    const m = /^([a-z][a-z0-9_]*)=(.*)$/.exec(line.trim())
    if (m) facts[m[1]] = m[2].trim()
  }
  return facts
}

const num = (v) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v))

// facts -> [{ id, label, level: 'ok'|'warn'|'fail', detail }]
const MODE_LABEL = { all: 'every lab leaves through IP Proxy', free: 'free labs leave through IP Proxy, saved servers directly', open: 'no proxy: every lab leaves directly' }

function evaluate (facts, { isMaster, quota, expectedEgressIp, mode = 'all' }) {
  const checks = []
  const add = (id, label, level, detail = '') => checks.push({ id, label, level, detail })

  add('podman', 'Container engine works', facts.podman && facts.podman !== 'FAIL' ? 'ok' : 'fail', facts.podman === 'FAIL' || !facts.podman ? 'podman did not answer as the runner user' : `version ${facts.podman}`)
  add('image', 'Lab image present', facts.image === 'ok' ? 'ok' : 'fail', facts.image === 'ok' ? '' : 'the lab image is missing on this host')
  add('lxcfs', 'lxcfs running', facts.lxcfs === 'active' ? 'ok' : 'fail', facts.lxcfs === 'active' ? '' : `lxcfs is ${facts.lxcfs || 'unknown'}`)
  if (quota) add('quota', 'Disk quotas available', facts.quota === 'ok' ? 'ok' : 'fail', facts.quota === 'ok' ? '' : 'the lab disk is not XFS with project quotas')
  else add('quota', 'Disk quotas available', 'warn', 'switched off for this host: disk limits are not enforced')

  const free = num(facts.disk_free_pct)
  add('disk', 'Disk space', free === null ? 'warn' : free < 5 ? 'fail' : free < 15 ? 'warn' : 'ok', free === null ? 'unknown' : `${free}% free`)
  const ufwOk = facts.ufw === 'active'
  add('firewall', 'Firewall active', ufwOk ? 'ok' : 'fail', ufwOk ? '' : 'ufw is not active')
  const rules = num(facts.egress_rules)
  add('abuse-blocks', 'Abuse ports blocked', rules !== null && rules >= 16 ? 'ok' : 'fail', rules === null ? 'unknown' : `${rules} rules (16 expected)`)

  if (!isMaster) {
    const v6 = num(facts.ipv6_block) >= 1
    add('ipv6', 'Lab IPv6 blocked', v6 ? 'ok' : 'fail', v6 ? '' : 'lab traffic could leave over IPv6 and bypass the proxy: run Setup Hosting again')
    add('tunnel', 'Tunnel to IP Proxy up', facts.wg_up === 'ok' ? 'ok' : 'fail', facts.wg_up === 'ok' ? '' : 'the WireGuard interface is down')
    const age = num(facts.wg_handshake_age)
    add('handshake', 'Tunnel handshake recent', age !== null && age <= WG_STALE_SECONDS ? 'ok' : 'fail',
      age === null ? 'no handshake yet: IP Proxy may not know this host (run the IP Proxy step)' : `${age}s ago`)
    const src = num(facts.route_src), uid = num(facts.route_uid)
    add('routing', 'Return route through IP Proxy', src >= 1 ? 'ok' : 'fail', src >= 1 ? '' : 'the route that sends replies back through the tunnel is missing')
    const wantUid = mode === 'all'
    const uidOk = wantUid ? uid >= 1 : !(uid >= 1)
    add('proxy-mode', 'Proxy mode applied', uidOk ? 'ok' : 'fail',
      uidOk ? MODE_LABEL[mode] : wantUid ? 'all lab traffic should leave through IP Proxy but the rule is missing: press "Apply" on the proxy mode' : 'lab traffic still leaves through IP Proxy although the mode says otherwise: press "Apply" on the proxy mode')
    const egress = facts.egress_ip
    if (wantUid) {
      if (!expectedEgressIp) add('egress-ip', "Outgoing address is IP Proxy's", 'warn', `not checked: set IP Proxy's public IP in the IP Proxy settings (saw ${egress || 'nothing'})`)
      else add('egress-ip', "Outgoing address is IP Proxy's", egress === expectedEgressIp ? 'ok' : 'fail', egress === expectedEgressIp ? egress : `labs leave from ${egress || 'unknown'}, expected ${expectedEgressIp}`)
    } else {
      const viaProxy = !!expectedEgressIp && egress === expectedEgressIp
      add('egress-ip', 'Outgoing address is this machine\'s own', viaProxy ? 'fail' : 'ok', viaProxy ? `still leaving from IP Proxy (${egress})` : `paid or unmarked labs leave from ${egress || 'unknown'}`)
    }
  }
  return checks
}

function overall (checks) {
  if (checks.some(c => c.level === 'fail')) return 'red'
  if (checks.some(c => c.level === 'warn')) return 'amber'
  return 'green'
}

const masterHealth = { value: null }

async function checkHost (host) {
  const isMaster = hostExec.isLocal(host)
  const at = Date.now()
  let facts
  try {
    const { stdout } = await hostExec.runScript(host, setupScript.healthScript({ isMaster, quota: isMaster ? true : host.quota !== false }), { timeoutMs: 60_000, asRoot: false })
    facts = parseFacts(stdout)
  } catch (err) {
    const result = { at, status: 'red', facts: {}, checks: [{ id: 'ssh', label: 'Reachable over SSH', level: 'fail', detail: isMaster ? err.message : `cannot connect or run the check: ${String(err.stderr || err.message).trim().slice(-200)}` }] }
    return remember(host, result)
  }
  const checks = [{ id: 'ssh', label: 'Reachable over SSH', level: 'ok', detail: '' }, ...evaluate(facts, {
    isMaster, quota: isMaster ? true : host.quota !== false,
    expectedEgressIp: (settings.oracle && settings.oracle.publicIp) || '',
    mode: settings.proxyMode || 'all'
  })]
  return remember(host, { at, status: overall(checks), facts, checks })
}

function remember (host, result) {
  if (hostExec.isLocal(host)) masterHealth.value = result
  else {
    const patch = { health: result }
    const cpus = Number(result.facts && result.facts.cpus)
    if (cpus > 0) patch.cpuCount = cpus
    const memory = Number(result.facts && result.facts.mem_total_mb)
    if (memory > 0) patch.memTotalMb = memory
    const net = result.facts && result.facts.netbackend
    if (net === 'pasta' || net === 'slirp4netns') patch.netBackend = net
    hostsStore.patchInternal(host.hostId, patch)
  }
  return result
}

function summary () {
  const hosts = [{ hostId: 'local', name: 'Master', health: masterHealth.value }, ...hostsStore.all().map(h => ({ hostId: h.hostId, name: h.name, health: h.health, enabled: h.enabled, state: h.state }))]
  const known = hosts.filter(h => h.health)
  const status = known.length === 0 ? 'unknown' : overall(known.map(h => ({ level: h.health.status === 'red' ? 'fail' : h.health.status === 'amber' ? 'warn' : 'ok' })))
  return { status, hosts }
}

// Checks every ready host (and the master) now. Sequential on purpose: each is
// one SSH session and a flood of simultaneous connections helps nobody.
async function checkAll () {
  const out = [await checkHost(hostExec.LOCAL)]
  for (const h of hostsStore.all().filter(x => x.state === 'ready' || x.state === 'awaiting_oracle')) out.push(await checkHost(h))
  return out
}

module.exports = { parseFacts, evaluate, overall, checkHost, checkAll, summary, WG_STALE_SECONDS, _masterHealth: masterHealth }
