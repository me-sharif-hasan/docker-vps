import { useState } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import ConfirmButton from '../../components/ConfirmButton'
import { Btn, Panel, Rows, Err, inputCls, useDo, when } from '../../components/kit'

export default function Domains() {
  const { data, error, refresh } = usePolling(api.domains, 20000)
  const act = useDo(refresh)
  const [dom, setDom] = useState('')
  return (
    <div className="space-y-5">
      <Err>{error || act.error}</Err>
      <Panel title="Customer domains">
        <Rows head={['Domain', 'Server', 'Ownership', 'Routed', 'Last check', 'Blocked', '']} empty="No domains."
          rows={(data?.domains || []).map((d) => [d.hostname, String(d.uuid).slice(0, 8), d.verified ? 'verified' : 'pending', String(!!d.routed), when(d.lastCheckAt), d.blocked ? 'BLOCKED' : '-',
            <ConfirmButton key="t" label="Take down" onConfirm={() => act.run(() => api.takedownDomain(d.domainId))} />])} />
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
