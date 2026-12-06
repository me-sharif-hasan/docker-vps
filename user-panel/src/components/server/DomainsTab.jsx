import React, { useState } from 'react'
import { MdLanguage } from 'react-icons/md'
import { api } from '../../api/client'
import Card from '../Card'
import { Badge, Button, CopyButton, Notice, Row, inputClass, useAction } from '../ui'

function DomainCard ({ s, d, reload }) {
  const check = useAction(); const remove = useAction()
  const r = d.records
  return (
    <div className="border border-line rounded-xl p-4 mb-3">
      <div className="flex items-center gap-3 flex-wrap mb-2">
        <span className="font-bold text-text">{d.hostname}</span>
        <Badge status={d.status} />
        <span className="ml-auto flex gap-2">
          <Button variant="ghost" disabled={check.busy} onClick={() => check.run(async () => { await api.checkDomain(s.uuid, d.domainId); await reload() })}>{check.busy ? 'Checking…' : 'Check DNS'}</Button>
          <Button variant="ghost" disabled={remove.busy} onClick={() => remove.run(async () => { await api.removeDomain(s.uuid, d.domainId); await reload() })}>Remove</Button>
        </span>
      </div>
      {(check.error || remove.error) && <Notice kind="error">{check.error || remove.error}</Notice>}

      <p className="text-muted text-sm mb-1"><b>1. Prove you own it.</b> Add this record at your DNS provider.</p>
      <Row label="Type">{r.ownership.type}</Row>
      <Row label="Name">{r.ownership.host}</Row>
      <Row label="Value">{r.ownership.value}</Row>

      <p className="text-muted text-sm mt-3 mb-1"><b>2. Point it at your server.</b></p>
      {r.routing ? (
        <>
          <Row label="Type">{r.routing.type}</Row>
          <Row label="Name">{r.routing.host}</Row>
          <Row label="Value">{r.routing.value}</Row>
        </>
      ) : <p className="text-faint text-xs">The address to point at is not published yet.</p>}
      {r.apexNote && <p className="text-faint text-xs mt-2">{r.apexNote}{r.apexAddress ? ` Address: ${r.apexAddress}` : ''}</p>}
      <p className="text-faint text-xs mt-1">{r.cloudflareNote}</p>

      {d.lastCheckResult && (
        <p className="text-sm mt-3 text-muted">
          Last check: ownership <b>{d.lastCheckResult.ownership}</b>, address <b>{d.lastCheckResult.routing}</b>. {(d.lastCheckResult.detail || []).join(' ')}
        </p>
      )}
    </div>
  )
}

function AddressRow ({ s, a, reload }) {
  const del = useAction(); const mode = useAction(); const port = useAction()
  const [p, setP] = useState(String(a.port))
  const managed = a.mode === 'managed'
  return (
    <div className="border border-line rounded-xl p-3 mb-2">
      <div className="flex items-center gap-2 flex-wrap">
        <a className="link font-mono text-xs" href={`https://${a.host}`} target="_blank" rel="noreferrer">https://{a.host}</a>
        <CopyButton value={`https://${a.host}`} label="" />
        {a.suspended && <span className="text-rose text-xs">Paused by support</span>}
        <span className="ml-auto flex gap-2 items-center">
          <input className={`${inputClass} w-24`} inputMode="numeric" aria-label="Port" value={p} onChange={(e) => setP(e.target.value.replace(/\D/g, ''))} />
          <Button variant="ghost" disabled={port.busy || !p || Number(p) === a.port} onClick={() => port.run(async () => { await api.updateSubdomain(s.uuid, a.name, { port: Number(p) }); await reload() })}>Save port</Button>
          <Button variant="ghost" disabled={del.busy} onClick={() => del.run(async () => { await api.removeSubdomain(s.uuid, a.name); await reload() })}>Delete</Button>
        </span>
      </div>
      <label className="flex items-center gap-2 mt-2 text-sm text-muted">
        <input type="checkbox" checked={managed} disabled={mode.busy} onChange={(e) => mode.run(async () => { await api.updateSubdomain(s.uuid, a.name, { mode: e.target.checked ? 'managed' : 'passthrough' }); await reload() })} />
        <span>{managed ? 'Automatic HTTPS: your app on this port speaks plain HTTP, we add the certificate.' : 'I handle HTTPS myself: your app on this port must serve its own certificate.'}</span>
      </label>
      {(del.error || mode.error || port.error) && <p className="text-rose text-sm mt-2" role="alert">{del.error || mode.error || port.error}</p>}
    </div>
  )
}

function ExtraAddresses ({ s, reload }) {
  const info = s.extraAddresses || { limit: 0, items: [] }
  const add = useAction()
  const [name, setName] = useState('')
  const [port, setPort] = useState('')
  const [auto, setAuto] = useState(true)
  if (!info.limit) return null
  const full = info.items.length >= info.limit
  return (
    <Card title="Extra addresses" icon={MdLanguage} hint={`Pick a name and point it at a port inside your server. ${info.items.length} of ${info.limit} used. Deleting one frees the name for anyone.`}>
      {info.items.length === 0 && <p className="text-muted text-sm mb-3">No extra addresses yet.</p>}
      {info.items.map((a) => <AddressRow key={a.name} s={s} a={a} reload={reload} />)}
      {!full && (
        <form className="flex gap-3 flex-wrap items-end mt-3" onSubmit={(e) => { e.preventDefault(); add.run(async () => { await api.addSubdomain(s.uuid, name.trim().toLowerCase(), Number(port), auto ? 'managed' : 'passthrough'); setName(''); setPort(''); await reload() }) }}>
          <label className="flex-1 min-w-[10rem] text-sm text-muted">
            <span className="block mb-1">Name</span>
            <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="my-shop" maxLength={30} />
          </label>
          <label className="w-32 text-sm text-muted">
            <span className="block mb-1">Port</span>
            <input className={inputClass} inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} placeholder="3000" />
          </label>
          <label className="flex items-center gap-2 text-sm text-muted pb-2">
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Automatic HTTPS
          </label>
          <Button disabled={add.busy || !name.trim() || !port}>Add address</Button>
        </form>
      )}
      {add.error && <p className="text-rose text-sm mt-2" role="alert">{add.error}</p>}
    </Card>
  )
}

export default function DomainsTab ({ s, reload }) {
  const caps = s.capabilities || {}
  const add = useAction()
  const [hostname, setHostname] = useState('')
  const [appPort, setAppPort] = useState('')

  return (
    <>
      {!caps.domainRouting && (
        <Notice kind="warn">
          Domain routing is being set up. You can add a domain and check its DNS now. Visitors will not reach your server through it until routing is switched on, and there is no HTTPS certificate yet.
        </Notice>
      )}
      {s.subdomain && (
        <Card title="Your server's address" icon={MdLanguage} hint="Included with your server. It forwards HTTPS traffic to port 443 inside your server, which handles its own certificate.">
          <Row label="Address">
            <span className="inline-flex items-center gap-2 font-mono text-xs">
              <a className="link" href={`https://${s.subdomain}`} target="_blank" rel="noreferrer">https://{s.subdomain}</a>
              <CopyButton value={`https://${s.subdomain}`} label="" />
            </span>
          </Row>
        </Card>
      )}
      <ExtraAddresses s={s} reload={reload} />
      <Card title="Your own domains" icon={MdLanguage}>
        {s.domains.length === 0 && <p className="text-muted text-sm mb-3">No domains yet.</p>}
        {s.domains.map((d) => <DomainCard key={d.domainId} s={s} d={d} reload={reload} />)}
        <form onSubmit={(e) => { e.preventDefault(); add.run(async () => { await api.addDomain(s.uuid, hostname, appPort ? Number(appPort) : null); setHostname(''); setAppPort(''); await reload() }) }} className="flex gap-2 items-end flex-wrap">
          <label className="flex-1 min-w-[12rem] text-sm text-muted">
            <span className="block mb-1">Domain</span>
            <input className={inputClass} value={hostname} onChange={(e) => setHostname(e.target.value)} placeholder="app.example.com" />
          </label>
          <label className="w-40 text-sm text-muted">
            <span className="block mb-1">Your app's port</span>
            <input className={inputClass} inputMode="numeric" value={appPort} onChange={(e) => setAppPort(e.target.value.replace(/\D/g, ''))} placeholder="3000" />
          </label>
          <Button disabled={add.busy || !hostname.trim()}>Add domain</Button>
        </form>
        {add.error && <p className="text-rose text-sm mt-2" role="alert">{add.error}</p>}
      </Card>
    </>
  )
}
