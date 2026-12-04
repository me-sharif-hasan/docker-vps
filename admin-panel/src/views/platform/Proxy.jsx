import { useState } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import { Btn, Panel, Err, Ok, CodeLine, inputCls, useDo } from '../../components/kit'

const MODE_HELP = {
  all: 'Every server on the extra hosts leaves through the IP Proxy, so everyone appears with the proxy address.',
  free: 'Free and temporary servers leave through the IP Proxy. Saved (paid) servers leave directly from their own machine.',
  open: 'No proxy. Every server leaves directly from its own machine. Use this to switch the proxy off.'
}

function Warnings({ impact, ack, setAck, label }) {
  return (
    <div className="mt-3 rounded-xl border border-amber-500 bg-amber-50 p-3 dark:bg-amber-500/10">
      <p className="mb-2 font-bold text-amber-700 dark:text-amber-400">Read this before you continue: some users can lose access</p>
      <ul className="mb-3 list-disc space-y-1 pl-5 text-sm text-navy-700 dark:text-white">
        {impact.warnings.map((w, i) => <li key={i}>{w}</li>)}
      </ul>
      <label className="flex items-start gap-2 text-sm font-bold text-navy-700 dark:text-white">
        <input type="checkbox" className="mt-1" checked={ack} onChange={(e) => setAck(e.target.checked)} />
        {label}
      </label>
    </div>
  )
}

export function ProxyMode({ proxy, refresh }) {
  const act = useDo(refresh)
  const [pick, setPick] = useState(null)
  const [impact, setImpact] = useState(null)
  const [ack, setAck] = useState(false)
  const [results, setResults] = useState(null)
  const choose = (id) => {
    setPick(id); setAck(false); setImpact(null); setResults(null)
    if (id !== proxy.mode) act.run(async () => setImpact(await api.proxyImpact({ kind: 'mode', mode: id })))
  }
  const apply = () => act.run(async () => {
    const r = await api.proxyMode(pick, true)
    setResults(r.results); setImpact(null); setAck(false); setPick(null)
  })
  const selected = pick || proxy.mode
  return (
    <Panel title="Proxy mode: where server traffic leaves from" hint="Applies to the extra hosts only. The master is not changed. Inbound SSH to servers works in every mode.">
      <Err>{act.error}</Err>
      <div className="space-y-2">
        {proxy.modes.map((m) => (
          <label key={m.id} className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 ${selected === m.id ? 'border-brand-500' : 'border-gray-200 dark:border-white/10'}`}>
            <input type="radio" name="proxymode" className="mt-1" checked={selected === m.id} onChange={() => choose(m.id)} />
            <span className="text-sm text-navy-700 dark:text-white">
              <b>{m.name}</b>{proxy.mode === m.id ? <span className="ml-2 rounded bg-green-500/20 px-2 py-0.5 text-xs text-green-600">current</span> : null}
              <span className="block text-gray-500">{MODE_HELP[m.id]}</span>
            </span>
          </label>
        ))}
      </div>
      {impact && pick && pick !== proxy.mode && (
        <>
          <Warnings impact={impact} ack={ack} setAck={setAck} label={`I understand. Change to "${proxy.modes.find((m) => m.id === pick).name}".`} />
          <div className="mt-3 flex gap-2">
            <Btn kind="danger" disabled={!ack || act.busy} onClick={apply}>{act.busy ? 'Applying...' : 'Apply to all extra hosts'}</Btn>
            <Btn kind="ghost" onClick={() => { setPick(null); setImpact(null) }}>Cancel</Btn>
          </div>
        </>
      )}
      {results && (
        <div className="mt-3 text-sm">
          {results.length === 0 && <Ok>Saved. There are no extra hosts to change yet.</Ok>}
          {results.map((r) => (
            <p key={r.hostId} className={r.ok ? 'text-green-600' : 'text-red-500'}>{r.ok ? 'OK' : 'FAILED'} {r.name}{r.error ? `: ${r.error}` : ''}</p>
          ))}
          {results.some((r) => !r.ok) && <p className="mt-1 text-amber-600">A failed host is shown red in the health list and receives no new servers until you press Apply again after fixing it.</p>}
        </div>
      )}
    </Panel>
  )
}

function Job({ onDone }) {
  const { data: job } = usePolling(api.proxyJob, 2000)
  const [fired, setFired] = useState(false)
  if (job && job.state !== 'running' && !fired) { setFired(true); setTimeout(onDone, 0) }
  if (!job) return null
  return (
    <div className="mt-3 rounded-xl bg-lightPrimary p-3 dark:bg-white/5">
      <p className="mb-2 text-sm font-bold text-navy-700 dark:text-white">{job.kind === 'switch' ? 'Switch' : 'Preparing the new IP Proxy'}: {job.state === 'running' ? 'running...' : job.state === 'ok' ? 'finished' : 'failed'}</p>
      <ol className="mb-2 space-y-1 text-sm">
        {job.steps.map((s, i) => (
          <li key={i} className={s.state === 'failed' ? 'text-red-500' : s.state === 'ok' ? 'text-green-600' : 'text-gray-500'}>
            {s.state === 'ok' ? 'OK' : s.state === 'failed' ? 'FAIL' : '...'} {s.name}{s.error ? `: ${s.error}` : ''}
          </li>
        ))}
      </ol>
      {job.error && <Err>{job.error}</Err>}
      {job.log.length > 0 && <details className="mt-2"><summary className="cursor-pointer text-xs text-gray-500">Log</summary><CodeLine>{job.log.join('\n')}</CodeLine></details>}
    </div>
  )
}

export function SwitchProxy({ proxy, oracle, refresh }) {
  const act = useDo(refresh)
  const c = proxy.candidate
  const [f, setF] = useState({})
  const [fp, setFp] = useState('')
  const [impact, setImpact] = useState(null)
  const [ack, setAck] = useState(false)
  const [watching, setWatching] = useState(!!(proxy.job && proxy.job.state === 'running'))
  const val = (k, d = '') => f[k] ?? (c && c[k]) ?? d
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const body = () => ({ address: val('address'), sshUser: val('sshUser'), sshKeyPath: val('sshKeyPath'), sshPort: Number(val('sshPort', 22)), wgPort: Number(val('wgPort', 51820)), wgInterface: val('wgInterface', 'wg0') })
  return (
    <Panel title="Switch to a different IP Proxy" hint={`Current: ${oracle.publicIp || 'not set'}. Use this to leave your current provider. A new server is prepared first, then every extra host is moved to it. The old one is never changed.`}>
      <Err>{act.error}</Err>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <input className={inputCls} placeholder="new proxy public IPv4" value={val('address')} onChange={set('address')} />
        <input className={inputCls} placeholder="SSH user (needs passwordless sudo)" value={val('sshUser')} onChange={set('sshUser')} />
        <input className={inputCls} placeholder="SSH key file on the master" value={val('sshKeyPath')} onChange={set('sshKeyPath')} />
        <input className={inputCls} placeholder="SSH port" inputMode="numeric" value={val('sshPort', 22)} onChange={set('sshPort')} />
        <input className={inputCls} placeholder="WireGuard UDP port" inputMode="numeric" value={val('wgPort', 51820)} onChange={set('wgPort')} />
        <input className={inputCls} placeholder="WireGuard interface" value={val('wgInterface', 'wg0')} onChange={set('wgInterface')} />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Btn disabled={act.busy} onClick={() => act.run(async () => { await api.proxyCandidate(body()); setF({}) })}>Save new proxy</Btn>
        {c && <Btn kind="ghost" disabled={act.busy} onClick={() => act.run(async () => { await api.proxyCandidateDrop(); setF({}); setImpact(null) })}>Discard</Btn>}
      </div>

      {c && (
        <div className="mt-4 space-y-3 text-sm text-navy-700 dark:text-white">
          <div>
            <b>1. Trust its SSH key:</b> {c.trusted ? <span className="text-green-600">trusted</span> : <span className="text-amber-600">not yet</span>}
            {!c.trusted && (
              <span className="ml-2 inline-flex flex-wrap items-center gap-2">
                <Btn kind="ghost" disabled={act.busy} onClick={() => act.run(async () => setFp((await api.proxyTrustFetch()).fingerprint))}>Fetch fingerprint</Btn>
                {fp && <><code className="break-all text-xs">{fp}</code><Btn onClick={() => act.run(async () => { await api.proxyTrustConfirm(fp); setFp('') })}>It matches: trust</Btn></>}
              </span>
            )}
          </div>
          <div>
            <b>2. Prepare the machine</b> (installs WireGuard, makes its key, turns on forwarding; never overwrites an existing setup): {c.prepared ? <span className="text-green-600">prepared, endpoint {c.wgEndpoint}</span> : <span className="text-amber-600">not yet</span>}
            <Btn className="ml-2" kind="ghost" disabled={!c.trusted || act.busy} onClick={() => act.run(async () => { await api.proxyPrepare(); setWatching(true) })}>{c.prepared ? 'Run again' : 'Prepare'}</Btn>
          </div>
          {c.prepared && <p className="text-amber-600">3. Open UDP {c.wgPort} (and each host's TCP port block) in the cloud security list of {c.address}. Nothing here can do that.</p>}
          {c.prepared && c.trusted && (
            <div>
              <Btn kind="danger" disabled={act.busy} onClick={() => act.run(async () => { setImpact(await api.proxyImpact({ kind: 'switch' })); setAck(false) })}>4. Review the switch</Btn>
              {impact && (
                <>
                  <Warnings impact={impact} ack={ack} setAck={setAck} label={`I understand that users can lose access. Move every extra host to ${c.address}.`} />
                  <div className="mt-3 flex gap-2">
                    <Btn kind="danger" disabled={!ack || act.busy} onClick={() => act.run(async () => { await api.proxySwitch(true); setWatching(true); setImpact(null); setAck(false) })}>Switch now</Btn>
                    <Btn kind="ghost" onClick={() => setImpact(null)}>Cancel</Btn>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}
      {(watching || proxy.job) && <Job onDone={() => { setWatching(false); refresh() }} />}
      {proxy.previous && <p className="mt-3 text-xs text-gray-500">Previous IP Proxy: {proxy.previous.publicIp}. It was not changed and still holds its rules. To go back, add it here as a new proxy and switch again.</p>}
    </Panel>
  )
}
