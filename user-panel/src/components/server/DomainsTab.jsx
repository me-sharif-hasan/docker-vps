import React, { useState } from 'react'
import { MdLanguage } from 'react-icons/md'
import { api } from '../../api/client'
import Card from '../Card'
import { Badge, Button, CopyButton, Notice, Row, inputClass, useAction } from '../ui'

function DomainCard ({ s, d, reload }) {
  const check = useAction(); const remove = useAction()
  const result = d.lastCheckResult
  const state = { '@': result?.root, '*': result?.wildcard }
  return (
    <div className="border border-line rounded-xl p-4 mb-3">
      <div className="flex items-center gap-3 flex-wrap mb-2">
        <span className="font-bold text-text">{d.hostname}</span>
        <Badge status={d.status} />
        <span className="ml-auto flex gap-2">
          <Button variant="ghost" disabled={check.busy} onClick={() => check.run(async () => { await api.checkDomain(s.uuid, d.domainId); await reload() })}>{check.busy ? 'Checking…' : 'Check DNS'}</Button>
          <Button variant="ghost" disabled={remove.busy} onClick={() => { if (window.confirm(`Remove ${d.hostname} and every address under it?`)) remove.run(async () => { await api.removeDomain(s.uuid, d.domainId); await reload() }) }}>Remove</Button>
        </span>
      </div>
      {(check.error || remove.error) && <Notice kind="error">{check.error || remove.error}</Notice>}
      {!d.records.configured && <p className="text-faint text-xs">The records to create are not published yet.</p>}
      {d.records.configured && (
        <>
          <p className="text-muted text-sm mb-1">Add these two records at your DNS provider. If you use Cloudflare, set them to "DNS only".</p>
          {d.records.items.map((r) => (
            <Row key={r.name} label={`${r.type} ${r.name}`}>
              <span className="inline-flex items-center gap-2 font-mono text-xs break-all">{r.value}<CopyButton value={r.value} label="" />{state[r.name] === 'ok' && <span className="text-mint">✓</span>}</span>
            </Row>
          ))}
          <p className="text-faint text-xs mt-2">Want just one subdomain? A single CNAME for that name, with the same value, is enough.</p>
        </>
      )}
      {(result?.detail || []).map((line) => <p key={line} className="text-sm mt-2 text-muted">{line}</p>)}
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
        {a.waiting && <span className="text-amber text-xs">Waiting for DNS</span>}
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
      {a.problem && <p className="text-muted text-xs mt-2">{a.problem}</p>}
      {(del.error || mode.error || port.error) && <p className="text-rose text-sm mt-2" role="alert">{del.error || mode.error || port.error}</p>}
    </div>
  )
}

function ExtraAddresses ({ s, reload }) {
  const info = s.extraAddresses || { limit: 0, items: [] }
  const own = info.ownDomains?.enabled ? s.domains : []
  const add = useAction()
  const [domain, setDomain] = useState('')
  const [name, setName] = useState('')
  const [port, setPort] = useState('')
  const [auto, setAuto] = useState(true)
  if (!info.limit) return null
  const full = info.items.length >= info.limit
  const chosen = own.some((d) => d.hostname === domain) ? domain : ''
  const submit = (e) => {
    e.preventDefault()
    add.run(async () => {
      await api.addSubdomain(s.uuid, { name: name.trim().toLowerCase(), port: Number(port), mode: auto ? 'managed' : 'passthrough', ...(chosen ? { domain: chosen } : {}) })
      setName(''); setPort(''); await reload()
    })
  }
  return (
    <Card title="Addresses" icon={MdLanguage} hint={`Point a name at a port inside your server. ${info.items.length} of ${info.limit} used.`}>
      {info.items.length === 0 && <p className="text-muted text-sm mb-3">No addresses yet.</p>}
      {info.items.map((a) => <AddressRow key={a.name} s={s} a={a} reload={reload} />)}
      {!full && (
        <form className="flex gap-3 flex-wrap items-end mt-3" onSubmit={submit}>
          {own.length > 0 && (
            <label className="min-w-[10rem] text-sm text-muted">
              <span className="block mb-1">Domain</span>
              <select className={inputClass} value={chosen} onChange={(e) => setDomain(e.target.value)}>
                <option value="">ServerKit (free name)</option>
                {own.map((d) => <option key={d.domainId} value={d.hostname}>{d.hostname}</option>)}
              </select>
            </label>
          )}
          <label className="flex-1 min-w-[10rem] text-sm text-muted">
            <span className="block mb-1">{chosen ? 'Subdomain (empty for the domain itself)' : 'Name'}</span>
            <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder={chosen ? 'shop' : 'my-shop'} maxLength={chosen ? 100 : 30} />
          </label>
          <label className="w-32 text-sm text-muted">
            <span className="block mb-1">Port</span>
            <input className={inputClass} inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} placeholder="3000" />
          </label>
          <label className="flex items-center gap-2 text-sm text-muted pb-2">
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Automatic HTTPS
          </label>
          <Button disabled={add.busy || (!chosen && !name.trim()) || !port}>{add.busy ? 'Adding…' : 'Add address'}</Button>
        </form>
      )}
      {add.error && <p className="text-rose text-sm mt-2" role="alert">{add.error}</p>}
    </Card>
  )
}

function OwnDomains ({ s, reload }) {
  const own = s.extraAddresses?.ownDomains
  const add = useAction()
  const [hostname, setHostname] = useState('')
  if (!own?.limit) return null
  return (
    <Card title="Your own domains" icon={MdLanguage} hint={`Use a domain you bought elsewhere. ${s.domains.length} of ${own.limit} used.`}>
      {!own.enabled && <Notice kind="warn">Own domains are being set up. You can add one and check its DNS now; addresses on it can be added once this is switched on.</Notice>}
      {s.domains.length === 0 && <p className="text-muted text-sm mb-3">No domains yet.</p>}
      {s.domains.map((d) => <DomainCard key={d.domainId} s={s} d={d} reload={reload} />)}
      {s.domains.length < own.limit && (
        <form onSubmit={(e) => { e.preventDefault(); add.run(async () => { await api.addDomain(s.uuid, hostname); setHostname(''); await reload() }) }} className="flex gap-2 items-end flex-wrap">
          <label className="flex-1 min-w-[12rem] text-sm text-muted">
            <span className="block mb-1">Domain</span>
            <input className={inputClass} value={hostname} onChange={(e) => setHostname(e.target.value)} placeholder="example.com" />
          </label>
          <Button disabled={add.busy || !hostname.trim()}>Add domain</Button>
        </form>
      )}
      {add.error && <p className="text-rose text-sm mt-2" role="alert">{add.error}</p>}
    </Card>
  )
}

export default function DomainsTab ({ s, reload }) {
  return (
    <>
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
      <OwnDomains s={s} reload={reload} />
    </>
  )
}
