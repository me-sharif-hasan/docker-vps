import { useState, useCallback } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import { Btn, Panel, Rows, Err, inputCls, useDo, when } from '../../components/kit'

export default function Audit() {
  const [q, setQ] = useState('')
  const [term, setTerm] = useState('')
  const load = useCallback(() => api.audit(term), [term])
  const { data, error } = usePolling(load, 20000, [term])
  const [result, setResult] = useState(null)
  const v = useDo()
  return (
    <div className="space-y-5">
      <Panel title="Audit log" hint="Hash-chained: edits and deletions are detectable. That is tamper-EVIDENT, not tamper-proof; keep an off-box copy for real assurance."
        actions={<Btn kind="ghost" disabled={v.busy} onClick={() => v.run(async () => setResult(await api.verifyAudit()))}>Verify chain</Btn>}>
        <Err>{error || v.error}</Err>
        {result && <p className={`mb-3 text-sm font-bold ${result.ok ? 'text-green-600' : 'text-red-500'}`}>{result.ok ? `Chain intact (${result.entries ?? ''} entries).` : `BROKEN at entry ${result.brokenAt ?? '?'}.`}</p>}
        <form className="mb-3 flex gap-2" onSubmit={(e) => { e.preventDefault(); setTerm(q) }}>
          <input className={inputCls} placeholder="filter by action, target or person" value={q} onChange={(e) => setQ(e.target.value)} />
          <Btn>Filter</Btn>
        </form>
        <Rows head={['When', 'Who', 'Action', 'Target', 'Detail']} empty="No entries."
          rows={(data || []).map((e) => [when(e.at), `${e.actor.type}:${e.actor.id}`, e.action, e.target || '', e.meta ? JSON.stringify(e.meta).slice(0, 120) : ''])} />
      </Panel>
    </div>
  )
}
