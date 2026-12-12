import { useState } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import ConfirmButton from '../../components/ConfirmButton'
import { Btn, Panel, Rows, Err, Ok, inputCls, useDo } from '../../components/kit'

const FIELDS = [['memoryMb', 'Memory MB'], ['cpuCores', 'CPU cores'], ['diskGb', 'Disk GB'], ['maxPorts', 'Max ports'], ['backupRetention', 'Backups kept'], ['bandwidthGb', 'Traffic GB/mo'], ['webPrice', 'Web price']]

export default function Plans() {
  const { data, error, refresh } = usePolling(api.plans, 30000)
  const act = useDo(refresh)
  const [edit, setEdit] = useState({})
  const [draft, setDraft] = useState({ planId: '', name: '', memoryMb: 1024, cpuCores: 1, diskGb: 10, maxPorts: 5, backupRetention: 3 })
  const [msg, setMsg] = useState('')
  const num = (v) => (v === '' ? '' : Number(v))
  return (
    <div className="space-y-5">
      <Panel title="Plans" hint="A server plan with a Web price (any text, e.g. 600 BDT / month) can be ordered on the web panel. Limits apply to NEW or recreated servers, and only while 'Apply plan limits' is on in Operations. Existing servers keep what they were created with.">
        <Err>{error || act.error}</Err><Ok>{msg}</Ok>
        <Rows head={['Plan', ...FIELDS.map((f) => f[1]), '']} rows={(data || []).map((p) => [
          <b key="n">{p.name} <span className="font-normal text-gray-500">({p.planId})</span></b>,
          ...FIELDS.map(([k]) => (
            <input key={k} className={`${inputCls} w-24`} value={edit[p.planId]?.[k] ?? p[k] ?? ''} onChange={(e) => setEdit({ ...edit, [p.planId]: { ...edit[p.planId], [k]: k === 'webPrice' ? e.target.value : num(e.target.value) } })} />
          )),
          <span key="a" className="flex gap-2">
            <Btn disabled={!edit[p.planId]} onClick={() => act.run(async () => { await api.updatePlan(p.planId, edit[p.planId]); setEdit({ ...edit, [p.planId]: undefined }); setMsg(`Saved ${p.planId}`) })}>Save</Btn>
            <ConfirmButton label="Delete" onConfirm={() => act.run(() => api.removePlan(p.planId))} />
          </span>])} />
      </Panel>
      <Panel title="New plan">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <input className={inputCls} placeholder="plan id" value={draft.planId} onChange={(e) => setDraft({ ...draft, planId: e.target.value })} />
          <input className={inputCls} placeholder="name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          {FIELDS.slice(0, 5).map(([k, l]) => <input key={k} className={inputCls} placeholder={l} value={draft[k] ?? ''} onChange={(e) => setDraft({ ...draft, [k]: num(e.target.value) })} />)}
        </div>
        <Btn className="mt-3" onClick={() => act.run(async () => { await api.createPlan(draft); setMsg('Plan created') })}>Create</Btn>
      </Panel>
    </div>
  )
}
