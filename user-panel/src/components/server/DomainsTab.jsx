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
