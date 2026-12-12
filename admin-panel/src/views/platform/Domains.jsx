import { useState } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import ConfirmButton from '../../components/ConfirmButton'
import CustomerIp from './CustomerIp'
import { Btn, Panel, Rows, Err, inputCls, useDo, when } from '../../components/kit'

export default function Domains() {
  const { data, error, refresh } = usePolling(api.domains, 20000)
  const act = useDo(refresh)
  const subs = usePolling(api.subdomains, 20000)
  const [dom, setDom] = useState('')
  return (
    <div className="space-y-5">
      <Err>{error || act.error}</Err>
      <CustomerIp />
      <Panel title="Customer domains">
        <Rows head={['Domain', 'Server', 'Ownership', 'Routed', 'Last check', 'Blocked', '']} empty="No domains."
          rows={(data?.domains || []).map((d) => [d.hostname, String(d.uuid).slice(0, 8), d.verified ? 'verified' : 'pending', String(!!d.routed), when(d.lastCheckAt), d.blocked ? 'BLOCKED' : '-',
            <ConfirmButton key="t" label="Take down" onConfirm={() => act.run(() => api.takedownDomain(d.domainId))} />])} />
      </Panel>
      <Panel title="Extra addresses" hint="Names subscribers picked for ports inside their servers. Pause stops one serving without deleting it.">
        <Err>{subs.error}</Err>
        <Rows head={['Address', 'Server', 'Port', 'HTTPS', 'Status', '']} empty="None yet."
          rows={(subs.data?.items || []).map((s) => [s.host || s.name, String(s.uuid).slice(0, 8), s.port, s.mode === 'managed' ? 'automatic' : 'own', s.suspended ? 'PAUSED' : 'live',
            <span key="a" className="flex gap-2">
              <Btn kind="ghost" onClick={() => act.run(async () => { await api.suspendSubdomain(s.name, !s.suspended); await subs.refresh() })}>{s.suspended ? 'Resume' : 'Pause'}</Btn>
              <ConfirmButton label="Take down" onConfirm={() => act.run(async () => { await api.takedownSubdomain(s.name); await subs.refresh() })} />
            </span>])} />
      </Panel>
      <Panel title="Blocked names" hint="A blocked name (and its subdomains) cannot be added by anyone. Taking down an existing domain is a separate action above.">
        <form className="mb-3 flex gap-2" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await api.blockDomain(dom); setDom('') }) }}>
          <input className={inputCls} placeholder="example.com" value={dom} onChange={(e) => setDom(e.target.value)} />
          <Btn>Block</Btn>
        </form>
        <Rows head={['Name', '']} empty="Nothing blocked." rows={(data?.blocked || []).map((b) => [b, <Btn key="u" kind="ghost" onClick={() => act.run(() => api.unblockDomain(b))}>Unblock</Btn>])} />
      </Panel>
    </div>
  )
}
