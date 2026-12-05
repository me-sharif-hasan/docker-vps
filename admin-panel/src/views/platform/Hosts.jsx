import { useEffect, useState } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import ConfirmButton from '../../components/ConfirmButton'
import { ProxyMode, SwitchProxy } from './Proxy'
import { Btn, Panel, Err, Ok, CodeLine, inputCls, useDo, when } from '../../components/kit'

const DOT = { green: 'bg-green-500', amber: 'bg-amber-500', red: 'bg-red-500', unknown: 'bg-gray-400' }
const STATE_TEXT = {
  new: 'Not trusted yet', trusted: 'Trusted, needs setup', setting_up: 'Setting up...', ready: 'Ready',
  setup_failed: 'Setup failed', awaiting_oracle: 'Waiting for the IP Proxy commands'
}
const LEVEL = { ok: 'text-green-600', warn: 'text-amber-600', fail: 'text-red-500' }
const LEVEL_MARK = { ok: 'OK', warn: 'WARN', fail: 'FAIL' }

function HealthDot({ status, size = 'h-3 w-3' }) {
  return <span role="img" aria-label={`health: ${status || 'unknown'}`} className={`inline-block ${size} rounded-full ${DOT[status] || DOT.unknown}`} />
}

function Checks({ health }) {
  if (!health) return <p className="text-sm text-gray-500">Not checked yet.</p>
  return (
    <div>
      <p className="mb-2 text-xs text-gray-500">Checked {when(health.at)}</p>
      <ul className="space-y-1 text-sm">
        {health.checks.map((c) => (
          <li key={c.id} className="flex gap-2">
            <span className={`w-10 shrink-0 text-xs font-bold ${LEVEL[c.level]}`}>{LEVEL_MARK[c.level]}</span>
            <span className="text-navy-700 dark:text-white">{c.label}{c.detail ? <span className="text-gray-500"> · {c.detail}</span> : null}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function SetupProgress({ hostId, onDone }) {
  const { data: job } = usePolling(() => api.hostSetupProgress(hostId), 2000, [hostId])
  const finished = !!job && job.state !== 'running'
  useEffect(() => { if (finished && onDone) onDone() }, [finished]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!job) return null
  return (
    <div className="mt-3 rounded-xl bg-lightPrimary p-3 dark:bg-white/5">
      <p className="mb-2 text-sm font-bold text-navy-700 dark:text-white">
        Setup: {job.state === 'running' ? 'running...' : job.state === 'ok' ? 'finished' : job.state === 'needs_oracle' ? 'waiting for IP Proxy' : 'failed'}
      </p>
      <ol className="mb-2 space-y-1 text-sm">
        {job.steps.map((s, i) => (
          <li key={i} className={s.state === 'failed' ? 'text-red-500' : s.state === 'ok' ? 'text-green-600' : 'text-gray-500'}>
            {s.state === 'ok' ? 'OK' : s.state === 'failed' ? 'FAIL' : '...'} {s.name}{s.error ? `: ${s.error}` : ''}
          </li>
        ))}
      </ol>
      {job.error && <Err>{job.error}</Err>}
      {job.state === 'needs_oracle' && (
        <p className="mb-2 text-sm text-amber-600">
          The machine is ready, but IP Proxy does not know it yet. Run the commands below ON THE IP PROXY, open the listed ports in the cloud security list, then press "Check health".
        </p>
      )}
      {job.oracleCommands && (job.state === 'needs_oracle' || job.state === 'failed') && <CodeLine>{job.oracleCommands}</CodeLine>}
      {job.log.length > 0 && <details className="mt-2"><summary className="cursor-pointer text-xs text-gray-500">Log</summary><CodeLine>{job.log.join('\n')}</CodeLine></details>}
    </div>
  )
}

function HostCard({ host, oracleReady, refresh }) {
  const act = useDo(refresh)
  const [fp, setFp] = useState('')
  const [cap, setCap] = useState('')
  const [running, setRunning] = useState(host.state === 'setting_up')
  const [msg, setMsg] = useState('')
  const status = host.health ? host.health.status : 'unknown'
  const canSetup = host.trusted && oracleReady && host.state !== 'setting_up'
  return (
    <Panel
      title={<span className="flex items-center gap-2"><HealthDot status={status} size="h-4 w-4" />{host.name}</span>}
      actions={<span className="text-sm text-gray-500">{host.load} / {host.maxHosts} servers</span>}>
      <Err>{act.error}</Err><Ok>{msg}</Ok>
      <p className="mb-1 text-sm text-gray-600 dark:text-gray-300">
        {host.sshUser}@{host.address}:{host.sshPort} · tunnel {host.tunnelIp} · ports {host.portStart}-{host.portEnd} · disk quotas {host.quota ? 'on' : 'OFF'}
      </p>
      <p className="mb-3 text-sm"><b>{STATE_TEXT[host.state] || host.state}</b>{host.enabled ? ' · receiving new servers' : ' · not receiving new servers'}</p>

      {!host.trusted && (
        <div className="mb-3 rounded-xl bg-lightPrimary p-3 dark:bg-white/5">
          <p className="mb-2 text-sm text-navy-700 dark:text-white">
            First, confirm this is the right machine. Fetch its SSH fingerprint, compare it with the one the machine itself shows (<code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>), then confirm.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Btn kind="ghost" disabled={act.busy} onClick={() => act.run(async () => setFp((await api.hostTrustFetch(host.hostId)).fingerprint))}>Fetch fingerprint</Btn>
            {fp && <><code className="break-all text-xs">{fp}</code><Btn onClick={() => act.run(async () => { await api.hostTrustConfirm(host.hostId, fp); setFp('') })}>It matches: trust</Btn></>}
          </div>
        </div>
      )}

      <div className="mb-3 flex flex-wrap gap-2">
        <Btn disabled={!canSetup || act.busy} title={!host.trusted ? 'Trust the host first' : !oracleReady ? 'Fill in the IP Proxy settings first' : ''}
          onClick={() => act.run(async () => { await api.hostSetup(host.hostId); setRunning(true) })}>
          Setup Hosting
        </Btn>
        <Btn kind="ghost" disabled={act.busy || !host.trusted} onClick={() => act.run(async () => { const r = await api.hostHealthCheck(host.hostId); setMsg(`Health: ${r.status}`) })}>Check health</Btn>
        {host.state === 'ready' && (
          <Btn kind={host.enabled ? 'danger' : 'primary'} disabled={act.busy} onClick={() => act.run(() => api.patchHost(host.hostId, { enabled: !host.enabled }))}>
            {host.enabled ? 'Stop sending new servers' : 'Start sending new servers'}
          </Btn>
        )}
        <ConfirmButton label="Remove" onConfirm={() => act.run(() => api.removeHost(host.hostId).then((r) => setMsg(r.reminder)))} />
      </div>

      <div className="mb-3 flex items-end gap-2">
        <label className="text-sm text-gray-600 dark:text-gray-300">Maximum servers (free and paid together)
          <input className={`${inputCls} mt-1 w-32`} inputMode="numeric" value={cap || host.maxHosts} onChange={(e) => setCap(e.target.value.replace(/\D/g, ''))} />
        </label>
        <Btn kind="ghost" disabled={!cap || act.busy} onClick={() => act.run(async () => { await api.patchHost(host.hostId, { maxHosts: Number(cap) }); setCap('') })}>Save</Btn>
      </div>

      {(running || host.job) && <SetupProgress hostId={host.hostId} onDone={() => { setRunning(false); refresh() }} />}
      <h5 className="mb-2 mt-4 font-bold text-navy-700 dark:text-white">Health</h5>
      <Checks health={host.health} />
    </Panel>
  )
}

function AddHost({ onAdded }) {
  const [f, setF] = useState({ name: '', address: '', sshUser: '', sshPort: '22', sshKeyPath: '', maxHosts: '10', quota: true, diskGb: '' })
  const [boot, setBoot] = useState(null)
  const act = useDo(onAdded)
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  return (
    <Panel title="Add a host" hint="Any new Debian or Ubuntu VPS. 1: run the first-boot script on it. 2: add its address below. 3: trust its fingerprint and press Setup Hosting.">
      <Err>{act.error}</Err>
      <div className="mb-3">
        <Btn kind="ghost" disabled={act.busy} onClick={() => act.run(async () => setBoot(await api.hostBootstrap()))}>Show first-boot script</Btn>
        {boot && <div className="mt-2"><p className="mb-1 text-sm text-gray-500">Paste into a root shell on the new machine, or into the provider's "user data" box when creating it. It holds only a public key.</p><CodeLine>{boot.script}</CodeLine></div>}
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <input className={inputCls} placeholder="name" value={f.name} onChange={set('name')} />
        <input className={inputCls} placeholder="IP address or host name" value={f.address} onChange={set('address')} />
        <input className={inputCls} placeholder="SSH user (empty = skadmin)" value={f.sshUser} onChange={set('sshUser')} />
        <input className={inputCls} placeholder="SSH port" inputMode="numeric" value={f.sshPort} onChange={set('sshPort')} />
        <input className={inputCls} placeholder="own key file on the master (empty = automatic)" value={f.sshKeyPath} onChange={set('sshKeyPath')} />
        <input className={inputCls} placeholder="maximum servers" inputMode="numeric" value={f.maxHosts} onChange={set('maxHosts')} />
        <input className={inputCls} placeholder="lab disk in GB (empty = automatic)" inputMode="numeric" value={f.diskGb} onChange={set('diskGb')} />
      </div>
      <label className="mt-3 flex items-center gap-2 text-sm text-navy-700 dark:text-white">
        <input type="checkbox" checked={f.quota} onChange={(e) => setF({ ...f, quota: e.target.checked })} />
        Enforce disk limits (Setup creates the lab disk if the machine has none)
      </label>
      <Btn className="mt-3" disabled={act.busy} onClick={() => act.run(async () => { await api.addHost({ ...f, sshPort: Number(f.sshPort), maxHosts: Number(f.maxHosts), diskGb: f.diskGb ? Number(f.diskGb) : null }); setF({ ...f, name: '', address: '' }) })}>Add host</Btn>
    </Panel>
  )
}

function OracleSettings({ oracle, refresh }) {
  const act = useDo(refresh)
  const [f, setF] = useState({})
  const [fp, setFp] = useState('')
  const [msg, setMsg] = useState('')
  const val = (k) => f[k] ?? oracle[k] ?? ''
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const field = (k, label, ph) => (
    <label className="text-sm text-gray-600 dark:text-gray-300"><span className="mb-1 block">{label}</span>
      <input className={inputCls} placeholder={ph} value={val(k)} onChange={set(k)} /></label>
  )
  return (
    <Panel title="IP Proxy (the hub every host tunnels to)" hint="Public SSH ports and every lab's outgoing traffic pass through IP Proxy. Nothing here is changed on IP Proxy unless you turn on automatic changes.">
      <Err>{act.error}</Err><Ok>{msg}</Ok>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {field('wgPublicKey', 'WireGuard public key of IP Proxy', '43 characters ending in =')}
        {field('wgEndpoint', 'WireGuard endpoint (IP Proxy public IP : port)', '203.0.113.5:51820')}
        {field('wgInterface', 'WireGuard interface on IP Proxy', 'wg0')}
        {field('tunnelPrefix', 'Tunnel network prefix', '10.200.0.')}
        {field('publicIp', "IP Proxy's public IP (what labs must appear as)", '203.0.113.5')}
        {field('bastionTunnelIp', "IP Proxy's tunnel address", '10.200.0.1')}
        {field('address', 'IP Proxy SSH address (only for automatic changes)', '')}
        {field('sshUser', 'IP Proxy SSH user', 'ubuntu')}
        {field('sshKeyPath', 'IP Proxy SSH key file on the master', '/home/app/.ssh/ipproxy')}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Btn disabled={!Object.keys(f).length || act.busy} onClick={() => act.run(async () => { await api.saveOracle(f); setF({}); setMsg('Saved') })}>Save</Btn>
        <Btn kind="ghost" disabled={!oracle.address || act.busy} onClick={() => act.run(async () => setFp((await api.oracleTrustFetch()).fingerprint))}>Fetch IP Proxy's fingerprint</Btn>
        {fp && <><code className="break-all text-xs">{fp}</code><Btn onClick={() => act.run(async () => { await api.oracleTrustConfirm(fp); setFp(''); setMsg('IP Proxy trusted') })}>It matches: trust</Btn></>}
        <span className="text-sm text-gray-500">IP Proxy key: {oracle.trusted ? 'trusted' : 'not trusted'}</span>
      </div>
      <label className="mt-3 flex items-start gap-2 text-sm text-navy-700 dark:text-white">
        <input type="checkbox" className="mt-1" checked={!!oracle.autoConfigure} disabled={!oracle.trusted} onChange={(e) => act.run(() => api.saveOracle({ autoConfigure: e.target.checked }))} />
        <span><b>Let Setup Hosting change IP Proxy automatically</b>
          <span className="block text-gray-500">Off (recommended at first): Setup shows the commands for you to review and run. IP Proxy is the only way in for every lab, so a wrong rule there affects everyone.</span></span>
      </label>
    </Panel>
  )
}

export default function Hosts() {
  const { data, error, refresh } = usePolling(api.hosts, 15000)
  const act = useDo(refresh)
  const [cap, setCap] = useState('')
  const [capEdited, setCapEdited] = useState(false)
  if (!data) return <Panel title="Hosts">{error ? <Err>{error}</Err> : 'Loading...'}</Panel>
  const status = data.summary.status
  return (
    <div className="space-y-5">
      <Err>{error || act.error}</Err>
      <Panel title={<span className="flex items-center gap-3"><HealthDot status={status} size="h-5 w-5" />Hosting health: {status === 'green' ? 'everything is up and running' : status === 'amber' ? 'running, needs attention' : status === 'red' ? 'something is wrong' : 'not checked yet'}</span>}
        actions={<Btn kind="ghost" disabled={act.busy} onClick={() => act.run(() => api.hostsHealthCheckAll())}>{act.busy ? 'Checking...' : 'Check everything now'}</Btn>}
        hint="Checked automatically every two minutes while extra hosts exist or placement is on. A host that is red receives no new servers.">
        <label className="mb-3 flex items-start gap-3 text-sm text-navy-700 dark:text-white">
          <input type="checkbox" className="mt-1" checked={data.enabled} onChange={(e) => act.run(() => api.hostsSettings({ enabled: e.target.checked }))} />
          <span><b>Spread new servers across hosts</b>
            <span className="block text-gray-500">Off: every new server goes to the master, exactly as before, whatever hosts are added. On: the host with the fewest servers (that still has room) gets the next one.</span></span>
        </label>
        <div className="flex items-end gap-2">
          <label className="text-sm text-gray-600 dark:text-gray-300">Master capacity, free and paid together (empty = no limit, but at most 10 free labs)
            <input className={`${inputCls} mt-1 w-32`} inputMode="numeric" value={capEdited ? cap : (data.master.cap ?? '')} onChange={(e) => { setCapEdited(true); setCap(e.target.value.replace(/\D/g, '')) }} />
          </label>
          <Btn kind="ghost" disabled={!capEdited} onClick={() => act.run(async () => { await api.hostsSettings({ masterCapacity: cap === '' ? null : Number(cap) }); setCap(''); setCapEdited(false) })}>Save</Btn>
        </div>
      </Panel>

      <Panel title={<span className="flex items-center gap-2"><HealthDot status={data.master.health ? data.master.health.status : 'unknown'} size="h-4 w-4" />Master (this server)</span>}
        actions={<span className="text-sm text-gray-500">{data.master.load} servers{data.master.cap ? ` / ${data.master.cap}` : ''}</span>}>
        <Checks health={data.master.health} />
      </Panel>

      {data.hosts.map((h) => <HostCard key={h.hostId} host={h} oracleReady={data.oracle.setupReady} refresh={refresh} />)}
      {data.hosts.length === 0 && <Panel title="No extra hosts yet"><p className="text-sm text-gray-500">Add one below. Until you do, and until you switch placement on, nothing changes.</p></Panel>}

      <AddHost onAdded={refresh} />
      <OracleSettings oracle={data.oracle} refresh={refresh} />
      <ProxyMode proxy={data.proxy} refresh={refresh} />
      <SwitchProxy proxy={data.proxy} oracle={data.oracle} refresh={refresh} />
    </div>
  )
}
