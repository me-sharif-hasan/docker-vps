import { useEffect, useState } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import StatusPill from '../../components/StatusPill'
import ConfirmButton from '../../components/ConfirmButton'
import { Btn, Panel, Rows, Err, Ok, CodeLine, inputCls, useDo, when } from '../../components/kit'

// On-premise API clients: pricing, clients, credits and keys.

const cr = (n) => (n == null ? '-' : Number(n).toLocaleString(undefined, { maximumFractionDigits: 4 }))
const hours = (s) => (s == null ? '-' : s >= 86400 ? `${(s / 86400).toFixed(1)} days` : `${(s / 3600).toFixed(1)} h`)

const PRICE_FIELDS = [
  ['referencePrice', 'Reference price per month'], ['referenceVcpu', 'Reference vCPU'], ['referenceRamGb', 'Reference RAM GB'], ['referenceDiskGb', 'Reference disk GB'],
  ['hoursPerMonth', 'Hours in a month'], ['cpuSharePct', 'CPU share %'], ['ramSharePct', 'RAM share %'], ['diskSharePct', 'Disk share %'],
  ['marginPct', 'Our margin %'], ['moneyPerCredit', 'Money per credit']
]
const LIMIT_FIELDS = [
  ['minMemoryMb', 'Min RAM MB'], ['maxMemoryMb', 'Max RAM MB'], ['minCpuCores', 'Min vCPU'], ['maxCpuCores', 'Max vCPU'],
  ['minDiskGb', 'Min disk GB'], ['maxDiskGb', 'Max disk GB'], ['maxVmsPerClient', 'Max VMs per client'], ['minRunwayMinutes', 'Minutes of credit needed to start'], ['backupRetention', 'Backups kept']
]
const SAMPLE_SIZES = [{ memoryMb: 1024, cpuCores: 1, diskGb: 20 }, { memoryMb: 2048, cpuCores: 1, diskGb: 40 }, { memoryMb: 4096, cpuCores: 2, diskGb: 70 }, { memoryMb: 8192, cpuCores: 4, diskGb: 100 }]

function Field({ label, value, onChange }) {
  return (
    <label className="text-xs font-semibold text-gray-500">
      {label}
      <input className={`${inputCls} mt-1`} inputMode="decimal" value={value ?? ''} onChange={(e) => onChange(e.target.value)} />
    </label>
  )
}

function Pricing() {
  const { data, error, refresh } = usePolling(api.apiPolicy, 60000)
  const act = useDo(refresh)
  const [draft, setDraft] = useState(null)
  const [preview, setPreview] = useState(null)
  const [msg, setMsg] = useState('')
  useEffect(() => { if (data && !draft) setDraft({ ...data.policy }) }, [data, draft])
  if (!data || !draft) return <Panel title="Pricing"><Err>{error}</Err>Loading…</Panel>

  const set = (k) => (v) => setDraft({ ...draft, [k]: v })
  const payload = () => Object.fromEntries([...PRICE_FIELDS, ...LIMIT_FIELDS].map(([k]) => [k, draft[k]]))
  const share = Number(draft.cpuSharePct) + Number(draft.ramSharePct) + Number(draft.diskSharePct)

  return (
    <Panel title="Pricing and limits" hint={`What a VM costs per second: the reference VPS price is split between CPU, RAM and disk by the share percentages, scaled to the VM's size, then our margin is added. Credits = money / money per credit. Every save is kept as version ${data.policy.version + 1}+; a VM keeps the price it was started under.`}
      note={`In force now: version ${data.policy.version || 'built-in defaults'} (${data.policy.currency}).`}>
      <Err>{error || act.error}</Err><Ok>{msg}</Ok>
      <h5 className="mb-2 text-sm font-bold text-navy-700 dark:text-white">Price model</h5>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        {PRICE_FIELDS.map(([k, l]) => <Field key={k} label={l} value={draft[k]} onChange={set(k)} />)}
      </div>
      {Math.abs(share - 100) > 0.001 && <p role="alert" className="mt-2 text-sm text-red-500">The three shares add up to {share}%, they must add up to 100%.</p>}
      <h5 className="mb-2 mt-4 text-sm font-bold text-navy-700 dark:text-white">What clients may order</h5>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        {LIMIT_FIELDS.map(([k, l]) => <Field key={k} label={l} value={draft[k]} onChange={set(k)} />)}
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        <Btn kind="ghost" onClick={() => act.run(async () => setPreview(await api.previewApiPolicy(payload(), SAMPLE_SIZES)))}>Preview prices</Btn>
        <Btn onClick={() => act.run(async () => { const r = await api.saveApiPolicy(payload()); setDraft({ ...r.policy }); setMsg(`Saved as version ${r.policy.version}. New starts use it.`) })}>Save pricing</Btn>
      </div>
      {preview && (
        <div className="mt-4">
          <Rows head={['Size', 'Our cost / hour', 'Margin / hour', 'Client pays / hour', 'Credits / hour', 'Credits / second']}
            rows={[{ label: `Reference (${draft.referenceVcpu} vCPU, ${draft.referenceRamGb} GB, ${draft.referenceDiskGb} GB)`, q: preview.reference }, ...preview.sizes.map((s) => ({ label: `${s.cpuCores} vCPU, ${s.memoryMb} MB, ${s.diskGb} GB`, q: s.quote }))].map(({ label, q }) => [
              label, (q.moneyPerSecond.base * 3600).toFixed(5), (q.moneyPerSecond.margin * 3600).toFixed(5), `${(q.moneyPerSecond.total * 3600).toFixed(5)} ${q.currency}`, cr(q.creditsPerHour), q.creditsPerSecond.toExponential(3)
            ])} />
        </div>
      )}
      <details className="mt-4 text-sm text-gray-500">
        <summary className="cursor-pointer font-semibold">Price history</summary>
        <Rows head={['Version', 'When', 'By', 'Margin %', 'Reference price', 'Money per credit']} rows={data.history.map((h) => [h.version, when(h.at), h.by || '-', h.params.marginPct, h.params.referencePrice, h.params.moneyPerCredit])} />
      </details>
    </Panel>
  )
}

function SecretOnce({ secret, onClose }) {
  return (
    <div className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-4 dark:bg-amber-500/10">
      <p className="mb-2 text-sm font-bold text-amber-700">Copy these now. The secret is never shown again.</p>
      <p className="text-xs font-semibold text-gray-500">Client ID</p><CodeLine>{secret.oauthClientId}</CodeLine>
      <p className="mt-2 text-xs font-semibold text-gray-500">Client secret</p><CodeLine>{secret.clientSecret}</CodeLine>
      <Btn kind="ghost" className="mt-3" onClick={onClose}>I have copied it</Btn>
    </div>
  )
}

function ClientDetail({ id, onClose }) {
  const { data, error, refresh } = usePolling(() => api.apiClient(id), 10000, [id])
  const act = useDo(refresh)
  const [credits, setCredits] = useState('')
  const [reason, setReason] = useState('')
  const [label, setLabel] = useState('')
  const [secret, setSecret] = useState(null)
  const [msg, setMsg] = useState('')
  if (!data) return <Panel title="API client"><Err>{error}</Err>Loading…</Panel>
  return (
    <Panel title={data.name} actions={<Btn kind="ghost" onClick={onClose}>Close</Btn>}
      note={`Balance ${cr(data.credits)} credits${data.runwaySeconds != null ? `, enough for ${hours(data.runwaySeconds)} at current use` : ''}. ${data.lapsedAt ? `Out of credits since ${when(data.lapsedAt)}: running VMs are stopped and kept for the grace period.` : ''}`}>
      <Err>{error || act.error}</Err><Ok>{msg}</Ok>
      {secret && <SecretOnce secret={secret} onClose={() => setSecret(null)} />}

      <h5 className="mb-2 text-sm font-bold text-navy-700 dark:text-white">Add or remove credits</h5>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs font-semibold text-gray-500">Credits (negative removes)<input className={`${inputCls} mt-1 w-40`} inputMode="decimal" value={credits} onChange={(e) => setCredits(e.target.value)} /></label>
        <label className="grow text-xs font-semibold text-gray-500">Reason (kept in the ledger)<input className={`${inputCls} mt-1`} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. prepaid invoice 42" /></label>
        <Btn onClick={() => act.run(async () => { const r = await api.addApiCredits(id, Number(credits), reason); setMsg(`Balance is now ${cr(r.credits)} credits`); setCredits(''); setReason('') })}>Add credits</Btn>
      </div>

      <h5 className="mb-2 mt-5 text-sm font-bold text-navy-700 dark:text-white">API keys</h5>
      <Rows head={['Label', 'Client ID', 'Created', 'Last used', 'State', '']} empty="No keys yet. Create one for the client to sign in with."
        rows={data.keys.map((k) => [k.label || '-', <code key="i" className="text-xs">{k.keyId}</code>, when(k.createdAt), when(k.lastUsedAt), <StatusPill key="s" status={k.revokedAt ? 'inactive' : 'active'} />,
          k.revokedAt ? '' : <ConfirmButton key="r" label="Revoke" onConfirm={() => act.run(() => api.revokeApiKey(id, k.keyId))} />])} />
      <div className="mt-3 flex items-end gap-2">
        <label className="text-xs font-semibold text-gray-500">Label<input className={`${inputCls} mt-1 w-60`} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. production" /></label>
        <Btn onClick={() => act.run(async () => { setSecret(await api.createApiKey(id, label)); setLabel('') })}>Create key</Btn>
      </div>

      <h5 className="mb-2 mt-5 text-sm font-bold text-navy-700 dark:text-white">VMs</h5>
      <Rows head={['Name', 'Status', 'Size', 'Price / hour', 'Used', 'Created']} empty="No VMs."
        rows={data.vms.map((v) => [v.name, <StatusPill key="s" status={v.status} />, `${v.cpu_cores} vCPU, ${v.memory_mb} MB, ${v.disk_gb} GB`, cr(v.price_per_hour), `${cr(v.credits_used)} cr / ${hours(v.runtime_seconds)}`, v.created_at ? when(Date.parse(v.created_at)) : '-'])} />

      <h5 className="mb-2 mt-5 text-sm font-bold text-navy-700 dark:text-white">Credits used per day (last 30 days)</h5>
      <Rows head={['Day (UTC)', 'Credits', 'Running time', 'By VM']} empty="No usage."
        rows={data.usage.filter((d) => d.credits || d.seconds).reverse().map((d) => [d.day, cr(d.credits), hours(d.seconds), d.vms.map((v) => `${v.name || v.vmId.slice(0, 8)}: ${cr(v.credits)}`).join(', ')])} />

      <h5 className="mb-2 mt-5 text-sm font-bold text-navy-700 dark:text-white">Credit ledger</h5>
      <Rows head={['When', 'Type', 'Credits', 'Balance after', 'Reason', 'By']} empty="Nothing yet."
        rows={data.ledger.map((e) => [when(e.at), e.type, cr(e.credits), cr(e.balanceAfter), e.reason || '-', e.by || '-'])} />
    </Panel>
  )
}

export default function ApiClients() {
  const { data, error, refresh } = usePolling(api.apiClients, 10000)
  const act = useDo(refresh)
  const [open, setOpen] = useState(null)
  const [draft, setDraft] = useState({ name: '', contact: '' })
  const rows = data?.clients || []
  return (
    <div className="space-y-5">
      <Pricing />
      <Panel title="API clients" hint="Companies that create servers through the API and pay with credits. Each has its own balance and its own keys. Suspending a client blocks its keys; its VMs keep running (and being charged) until they are stopped.">
        <Err>{error || act.error}</Err>
        <Rows head={['Client', 'State', 'Credits', 'Running / VMs', 'Used today', 'Lasts', '']} empty="No API clients yet."
          rows={rows.map((c) => [
            <button key="n" className="font-bold text-brand-500 hover:underline" onClick={() => setOpen(c.clientId)}>{c.name}</button>,
            <StatusPill key="s" status={c.lapsedAt ? 'reclaim_grace' : c.status} />, cr(c.credits), `${c.running} / ${c.vmCount}`, cr(c.spentToday), hours(c.runwaySeconds),
            c.status === 'active'
              ? <ConfirmButton key="a" label="Suspend" onConfirm={() => act.run(() => api.updateApiClient(c.clientId, { status: 'suspended' }))} />
              : <Btn key="a" kind="ghost" onClick={() => act.run(() => api.updateApiClient(c.clientId, { status: 'active' }))}>Resume</Btn>
          ])} />
      </Panel>
      {open && <ClientDetail id={open} onClose={() => setOpen(null)} />}
      <Panel title="New API client">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <input className={inputCls} placeholder="Company name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          <input className={inputCls} placeholder="Contact (email or phone)" value={draft.contact} onChange={(e) => setDraft({ ...draft, contact: e.target.value })} />
          <Btn onClick={() => act.run(async () => { const c = await api.createApiClient(draft); setDraft({ name: '', contact: '' }); setOpen(c.clientId) })}>Create client</Btn>
        </div>
      </Panel>
    </div>
  )
}
