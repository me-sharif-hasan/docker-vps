'use strict'

const { settings, saveSettings } = require('../settings')
const { requireRole } = require('../lib/platform/admin-guard')
const audit = require('../lib/platform/audit')
const hostsStore = require('../lib/hosts/store')
const placement = require('../lib/hosts/placement')
const health = require('../lib/hosts/health')
const setup = require('../lib/hosts/setup')
const setupScript = require('../lib/hosts/setup-script')
const proxy = require('../lib/hosts/proxy')
const hostExec = require('../lib/hosts/exec')

// Admin API for machines that host labs. Reading needs `viewer`; every change
// needs `owner`, because a host runs customer servers and holds an SSH key.

const WG_KEY_RE = /^[A-Za-z0-9+/]{43}=$/
const ENDPOINT_RE = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):\d{1,5}$/
const IFACE_RE = /^[a-z][a-z0-9_-]{0,14}$/
const PREFIX_RE = /^(\d{1,3}\.){3}$/
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/

function oracleView (o) {
  const { pendingHostKey, ...rest } = o
  return { ...rest, trusted: !!o.knownHostsFile, setupReady: setup.oracleReady() }
}

function hostView (h) {
  const job = setup.getJob(h.hostId)
  return {
    ...hostsStore.publicView(h),
    load: placement.loadOf(h.hostId),
    job: job ? { state: job.state, steps: job.steps, startedAt: job.startedAt, finishedAt: job.finishedAt, error: job.error } : null
  }
}

module.exports = async function adminHostsRoutes (app) {
  const ok = (data) => ({ success: true, data })
  const bad = (reply, err) => reply.code(err.statusCode || 400).send({ success: false, error: err.message || String(err) })
  const viewer = { preHandler: requireRole('viewer') }
  const owner = { preHandler: requireRole('owner') }
  const note = (request, action, target = null, meta = {}) => audit.record({ actor: { type: 'admin', id: request.admin.username }, action: `admin.host.${action}`, target, meta })

  app.get('/api/admin/hosts', viewer, async () => ok({
    enabled: !!settings.hostsEnabled,
    master: { hostId: 'local', name: 'Master', load: placement.loadOf('local'), cap: settings.masterCapacity ?? null, health: health._masterHealth.value },
    hosts: hostsStore.all().map(hostView),
    oracle: oracleView(settings.oracle),
    proxy: {
      mode: settings.proxyMode, modes: proxy.MODES.map(id => ({ id, name: proxy.MODE_NAME[id] })),
      candidate: proxy.candidateView(settings.proxyCandidate),
      previous: settings.proxyPrevious ? { address: settings.proxyPrevious.address, publicIp: settings.proxyPrevious.publicIp } : null,
      job: proxy.getJob() ? { ...proxy.getJob(), log: proxy.getJob().log.slice(-200) } : null
    },
    summary: health.summary()
  }))

  // The switch (off = every new server goes to the master, whatever hosts exist)
  // and the master's own capacity (null = no limit from placement).
  app.put('/api/admin/hosts/settings', owner, async (request, reply) => {
    const b = request.body || {}
    const next = {}
    if (b.enabled !== undefined) { if (typeof b.enabled !== 'boolean') return bad(reply, new Error('enabled must be true or false')); next.hostsEnabled = b.enabled }
    if (b.masterCapacity !== undefined) {
      if (b.masterCapacity !== null && (!Number.isInteger(b.masterCapacity) || b.masterCapacity < 1 || b.masterCapacity > 10000)) return bad(reply, new Error('The master capacity must be a whole number from 1 to 10000, or empty for no limit'))
      next.masterCapacity = b.masterCapacity
    }
    Object.assign(settings, next); saveSettings()
    note(request, 'settings', null, next)
    return ok({ enabled: settings.hostsEnabled, masterCapacity: settings.masterCapacity })
  })

  app.get('/api/admin/hosts/health', viewer, async () => ok(health.summary()))

  app.post('/api/admin/hosts/health-check', owner, async (request) => {
    const r = await health.checkAll()
    note(request, 'health_check_all')
    return ok({ results: r.map(x => x.status), summary: health.summary() })
  })

  // The script to run once on a brand-new machine.
  app.get('/api/admin/hosts/bootstrap', owner, async (request, reply) => {
    try { return ok(await setup.bootstrap()) } catch (err) { return bad(reply, err) }
  })

  app.post('/api/admin/hosts', owner, async (request, reply) => {
    try {
      const body = { ...(request.body || {}) }
      // No key or user given: the machine was prepared with the first-boot script.
      if (!body.sshKeyPath) body.sshKeyPath = (await setup.managedKey()).path
      if (!body.sshUser) body.sshUser = setupScript.ADMIN_USER
      const h = hostsStore.add(body, settings.oracle.tunnelPrefix)
      note(request, 'add', h.hostId, { address: h.address })
      return ok(hostView(h))
    } catch (err) { return bad(reply, err) }
  })

  app.patch('/api/admin/hosts/:hostId', owner, async (request, reply) => {
    try {
      const h = hostsStore.update(request.params.hostId, request.body || {})
      note(request, 'update', h.hostId, { maxHosts: h.maxHosts, enabled: h.enabled })
      return ok(hostView(h))
    } catch (err) { return bad(reply, err) }
  })

  app.delete('/api/admin/hosts/:hostId', owner, async (request, reply) => {
    const h = hostsStore.get(request.params.hostId)
    if (!h) return reply.code(404).send({ success: false, error: 'Host not found' })
    if (placement.loadOf(h.hostId) > 0) return reply.code(409).send({ success: false, error: 'This host still has servers on it. Disable it and wait for them to end, or delete them first.' })
    const job = setup.getJob(h.hostId)
    if (job && job.state === 'running') return reply.code(409).send({ success: false, error: 'Setup is running on this host' })
    hostsStore.remove(h.hostId)
    note(request, 'remove', h.hostId, { address: h.address })
    return ok({ removed: true, reminder: 'The tunnel peer and port forwarding on IP Proxy, and the software on the machine, were not removed.' })
  })

  app.post('/api/admin/hosts/:hostId/trust/fetch', owner, async (request, reply) => {
    try { return ok(await setup.proposeTrust(request.params.hostId)) } catch (err) { return bad(reply, err) }
  })
  app.post('/api/admin/hosts/:hostId/trust/confirm', owner, async (request, reply) => {
    try {
      const h = setup.confirmTrust(request.params.hostId, request.body && request.body.fingerprint)
      note(request, 'trust', h.hostId, { fingerprint: h.hostKeyFingerprint })
      return ok(hostView(h))
    } catch (err) { return bad(reply, err) }
  })

  app.post('/api/admin/hosts/:hostId/setup', owner, async (request, reply) => {
    try {
      const job = setup.startSetup(request.params.hostId)
      note(request, 'setup_start', request.params.hostId)
      return ok({ jobId: job.jobId, state: job.state })
    } catch (err) { return bad(reply, err) }
  })

  app.get('/api/admin/hosts/:hostId/setup', viewer, async (request, reply) => {
    const job = setup.getJob(request.params.hostId)
    if (!job) return reply.code(404).send({ success: false, error: 'No setup has run for this host in this session' })
    return ok({ ...job, log: job.log.slice(-200) })
  })

  app.post('/api/admin/hosts/:hostId/health-check', owner, async (request, reply) => {
    const h = hostsStore.get(request.params.hostId)
    if (!h) return reply.code(404).send({ success: false, error: 'Host not found' })
    const result = await health.checkHost(h)
    // After the IP Proxy commands were run by hand, a clean check completes setup.
    if (h.state === 'awaiting_oracle' && result.status !== 'red') hostsStore.patchInternal(h.hostId, { state: 'ready', lastSetup: { at: Date.now(), ok: true } })
    note(request, 'health_check', h.hostId, { status: result.status })
    return ok(result)
  })

  // ── IP Proxy (the hub every host tunnels to) ────────────────────────────
  app.put('/api/admin/hosts/oracle', owner, async (request, reply) => {
    const b = request.body || {}
    const o = settings.oracle
    const next = {}
    try {
      const str = (k, re, msg) => { if (b[k] !== undefined) { if (typeof b[k] !== 'string' || (b[k] !== '' && !re.test(b[k]))) throw new Error(msg); next[k] = b[k] } }
      str('wgPublicKey', WG_KEY_RE, 'The WireGuard public key is not valid')
      str('wgEndpoint', ENDPOINT_RE, 'The endpoint must look like 203.0.113.5:51820')
      str('wgInterface', IFACE_RE, 'The interface name is not valid')
      str('tunnelPrefix', PREFIX_RE, 'The tunnel prefix must look like 10.200.0.')
      str('bastionTunnelIp', IPV4_RE, 'The bastion tunnel address is not valid')
      str('publicIp', IPV4_RE, "IP Proxy's public IP is not valid")
      if (b.address !== undefined || b.sshUser !== undefined || b.sshPort !== undefined || b.sshKeyPath !== undefined) {
        const conn = hostsStore.validateConnection({ address: b.address ?? o.address, sshUser: b.sshUser ?? o.sshUser, sshPort: b.sshPort ?? o.sshPort, sshKeyPath: b.sshKeyPath ?? o.sshKeyPath })
        if (conn.address !== o.address || conn.sshPort !== o.sshPort) { next.knownHostsFile = ''; next.hostKeyFingerprint = '' } // new machine: trust again
        Object.assign(next, conn)
      }
      if (b.autoConfigure !== undefined) {
        if (typeof b.autoConfigure !== 'boolean') throw new Error('autoConfigure must be true or false')
        if (b.autoConfigure && !(next.knownHostsFile ?? o.knownHostsFile)) throw new Error('Trust the IP Proxy host key before allowing automatic changes')
        next.autoConfigure = b.autoConfigure
      }
    } catch (err) { return bad(reply, err) }
    Object.assign(o, next)
    saveSettings()
    note(request, 'oracle_update', null, { fields: Object.keys(next).filter(k => k !== 'sshKeyPath') })
    return ok(oracleView(o))
  })

  app.post('/api/admin/hosts/oracle/trust/fetch', owner, async (request, reply) => {
    try { return ok(await setup.proposeOracleTrust()) } catch (err) { return bad(reply, err) }
  })
  app.post('/api/admin/hosts/oracle/trust/confirm', owner, async (request, reply) => {
    try { const r = setup.confirmOracleTrust(request.body && request.body.fingerprint); note(request, 'oracle_trust', null, r); return ok(r) } catch (err) { return bad(reply, err) }
  })

  // ── proxy mode (all / free only / none) and switching to another IP Proxy ──
  // Changes that move people's addresses need `confirm: true`; without it the
  // server answers 409 with the exact warnings, so no client can skip them.
  const confirmable = (reply, err) => err.impact ? reply.code(409).send({ success: false, error: err.message, impact: err.impact }) : bad(reply, err)

  app.get('/api/admin/hosts/proxy/impact', viewer, async (request, reply) => {
    try {
      const q = request.query || {}
      return ok(q.kind === 'switch' ? proxy.switchImpact() : proxy.modeImpact(q.mode))
    } catch (err) { return bad(reply, err) }
  })

  app.put('/api/admin/hosts/proxy/mode', owner, async (request, reply) => {
    const b = request.body || {}
    try {
      const r = await proxy.applyMode(b.mode, { confirm: b.confirm })
      note(request, 'proxy_mode', null, { to: r.mode, failed: r.results.filter(x => !x.ok).length })
      return ok(r)
    } catch (err) { return confirmable(reply, err) }
  })

  app.put('/api/admin/hosts/proxy/candidate', owner, async (request, reply) => {
    try {
      const c = proxy.saveCandidate(request.body || {})
      note(request, 'proxy_candidate', null, { address: c.address })
      return ok(c)
    } catch (err) { return bad(reply, err) }
  })
  app.delete('/api/admin/hosts/proxy/candidate', owner, async (request) => { proxy.dropCandidate(); note(request, 'proxy_candidate_drop'); return ok({ removed: true }) })
  app.post('/api/admin/hosts/proxy/candidate/trust/fetch', owner, async (request, reply) => {
    try { return ok(await proxy.candidateTrustFetch()) } catch (err) { return bad(reply, err) }
  })
  app.post('/api/admin/hosts/proxy/candidate/trust/confirm', owner, async (request, reply) => {
    try { const c = proxy.candidateTrustConfirm(request.body && request.body.fingerprint); note(request, 'proxy_candidate_trust', null, { fingerprint: c.hostKeyFingerprint }); return ok(c) } catch (err) { return bad(reply, err) }
  })
  app.post('/api/admin/hosts/proxy/candidate/prepare', owner, async (request, reply) => {
    try { const j = proxy.startPrepare(); note(request, 'proxy_prepare'); return ok({ jobId: j.jobId, state: j.state }) } catch (err) { return bad(reply, err) }
  })
  app.post('/api/admin/hosts/proxy/switch', owner, async (request, reply) => {
    try {
      const j = proxy.startSwitch({ confirm: request.body && request.body.confirm })
      note(request, 'proxy_switch_start')
      return ok({ jobId: j.jobId, state: j.state })
    } catch (err) { return confirmable(reply, err) }
  })
  app.get('/api/admin/hosts/proxy/job', viewer, async (request, reply) => {
    const j = proxy.getJob()
    if (!j) return reply.code(404).send({ success: false, error: 'No IP Proxy job has run in this session' })
    return ok({ ...j, log: j.log.slice(-200) })
  })
}
