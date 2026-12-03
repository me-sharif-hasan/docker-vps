import React, { useState } from 'react'
import { api } from '../../api/client'
import Card from '../Card'
import { Badge, Button, Field, Notice, inputClass, useAction } from '../ui'

export default function NetworkTab ({ s, reload }) {
  const caps = s.capabilities || {}
  const add = useAction(); const rule = useAction(); const udp = useAction(); const toggle = useAction()
  const [port, setPort] = useState('')
  const [cidr, setCidr] = useState('')
  const [useCase, setUseCase] = useState('')

  return (
    <>
      {!caps.portForwarding && (
        <Notice kind="warn">
          Port forwarding is being set up. You can save the ports you want now; they will not accept connections until it is switched on, and the list below says "draft" until then.
        </Notice>
      )}

      <Card title="Forwarded ports">
        <p className="text-gray-700 text-sm mb-3">
          Websites use your domain over HTTPS and need no port here. Other TCP services (a game server, a database) get a port we assign. You choose which port inside your server it leads to.
          Your plan allows {s.plan.maxPorts} ports.
        </p>
        {toggle.error && <Notice kind="error">{toggle.error}</Notice>}
        {s.forwards.length === 0 && <p className="text-gray-700 text-sm mb-3">No ports yet.</p>}
        <ul className="divide-y divide-gray-100 mb-4">
          {s.forwards.map((f) => (
            <li key={f.forwardId} className="py-2 flex items-center gap-3 flex-wrap text-sm">
              <span className="font-mono text-navy-700">{s.host}:{f.externalPort}</span>
              <span className="text-gray-700">→ port {f.internalPort} ({f.protocol.toUpperCase()})</span>
              <Badge status={f.status} />
              <span className="ml-auto flex gap-2">
                <Button variant="ghost" disabled={toggle.busy} onClick={() => toggle.run(async () => { await api.setForward(s.uuid, f.forwardId, !f.enabled); await reload() })}>{f.enabled ? 'Turn off' : 'Turn on'}</Button>
                <Button variant="ghost" disabled={toggle.busy} onClick={() => toggle.run(async () => { await api.removeForward(s.uuid, f.forwardId); await reload() })}>Remove</Button>
              </span>
            </li>
          ))}
        </ul>
        <form onSubmit={(e) => { e.preventDefault(); add.run(async () => { await api.addForward(s.uuid, Number(port)); setPort(''); await reload() }) }} className="flex gap-2 items-end">
          <label className="flex-1 text-sm text-gray-700">
            <span className="block mb-1">Port inside your server</span>
            <input className={inputClass} inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} placeholder="e.g. 25565" />
          </label>
          <Button disabled={add.busy || !port}>Add TCP port</Button>
        </form>
        {add.error && <p className="text-red-600 text-sm mt-2" role="alert">{add.error}</p>}
        <p className="text-gray-600 text-xs mt-2">Port 22 is for SSH and is handled for you. Mail ports are blocked.</p>
      </Card>

      <Card title="UDP">
        {!caps.udp ? (
          <p className="text-gray-700 text-sm">UDP is not available yet. When it opens, you will be able to ask for it here and say what you will run.</p>
        ) : s.udp.status === 'approved' ? (
          <p className="text-gray-700 text-sm">UDP is approved for this server. Add a UDP port above by choosing UDP when adding.</p>
        ) : s.udp.status === 'requested' ? (
          <Notice>Your UDP request is waiting for review.</Notice>
        ) : (
          <>
            {s.udp.status === 'denied' && <Notice kind="warn">The last request was declined{s.udp.note ? `: ${s.udp.note}` : '.'} You can ask again.</Notice>}
            <Field label="What will you run on UDP?" hint="For example: a game server for friends. We review each request.">
              <textarea className={inputClass} rows={3} maxLength={500} value={useCase} onChange={(e) => setUseCase(e.target.value)} />
            </Field>
            {udp.error && <Notice kind="error">{udp.error}</Notice>}
            <Button disabled={udp.busy || useCase.trim().length < 10} onClick={() => udp.run(async () => { await api.requestUdp(s.uuid, useCase); setUseCase(''); await reload() })}>Request UDP</Button>
          </>
        )}
      </Card>

      <Card title="Allowed addresses">
        {!caps.ipRules && <Notice kind="warn">Address rules are saved as drafts for now. Nothing is blocked until they are switched on.</Notice>}
        <p className="text-gray-700 text-sm mb-3">Only these addresses may reach your forwarded ports. Leave the list empty to allow everyone.</p>
        {s.accessRules.length === 0 && <p className="text-gray-700 text-sm mb-3">No rules.</p>}
        <ul className="divide-y divide-gray-100 mb-4">
          {s.accessRules.map((r) => (
            <li key={r.ruleId} className="py-2 flex items-center gap-3 text-sm">
              <span className="font-mono text-navy-700">{r.cidr}</span>
              {r.note && <span className="text-gray-700">{r.note}</span>}
              <Badge status={r.status} />
              <Button variant="ghost" className="ml-auto" onClick={() => rule.run(async () => { await api.removeRule(s.uuid, r.ruleId); await reload() })}>Remove</Button>
            </li>
          ))}
        </ul>
        <form onSubmit={(e) => { e.preventDefault(); rule.run(async () => { await api.addRule(s.uuid, cidr, ''); setCidr(''); await reload() }) }} className="flex gap-2 items-end">
          <label className="flex-1 text-sm text-gray-700">
            <span className="block mb-1">Address or range</span>
            <input className={inputClass} value={cidr} onChange={(e) => setCidr(e.target.value)} placeholder="203.0.113.5 or 203.0.113.0/24" />
          </label>
          <Button disabled={rule.busy || !cidr.trim()}>Add</Button>
        </form>
        {rule.error && <p className="text-red-600 text-sm mt-2" role="alert">{rule.error}</p>}
      </Card>
    </>
  )
}
