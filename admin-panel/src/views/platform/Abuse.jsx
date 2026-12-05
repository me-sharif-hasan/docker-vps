import { useState } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import ConfirmButton from '../../components/ConfirmButton'
import Device, { Country } from '../../components/Device'
import { Btn, Panel, Rows, Err, inputCls, useDo, when } from '../../components/kit'

export default function Abuse() {
  const abuse = usePolling(api.abuse, 15000)
  const udp = usePolling(api.udp, 15000)
  const refresh = async () => { await abuse.refresh(); await udp.refresh() }
  const act = useDo(refresh)
  const [note, setNote] = useState('')
  const d = abuse.data
  return (
    <div className="space-y-5">
      <Err>{abuse.error || udp.error || act.error}</Err>
      <Panel title="UDP requests" note={`UDP ${udp.data?.open ? 'open for requests' : 'closed: users cannot ask yet'}`} hint="Switch lives in Operations. Approve only a clear, legitimate use case.">
        <input className={`${inputCls} mb-3`} placeholder="optional note shown with your decision" value={note} onChange={(e) => setNote(e.target.value)} />
        <Rows head={['Server', 'Status', 'Use case', 'Requested', '']} empty="No UDP requests."
          rows={(udp.data?.requests || []).map((r) => [String(r.uuid).slice(0, 8), r.status, r.useCase, when(r.requestedAt),
            <span key="a" className="flex gap-2">
              {r.status === 'requested' && <><Btn onClick={() => act.run(() => api.decideUdp(r.uuid, 'approved', note))}>Approve</Btn><Btn kind="danger" onClick={() => act.run(() => api.decideUdp(r.uuid, 'denied', note))}>Deny</Btn></>}
              {r.status === 'approved' && <ConfirmButton label="Revoke" onConfirm={() => act.run(() => api.revokeUdp(r.uuid, note))} />}
            </span>])} />
      </Panel>
      <Panel title="Abuse reports" hint="Submitted from the public report form.">
        <Rows head={['When', 'Target', 'Details', 'Contact', 'Status', '']} empty="No reports."
          rows={(d?.reports || []).map((r) => [when(r.createdAt), r.target, r.details, r.contact || '-', r.status === 'resolved' ? `resolved by ${r.resolvedBy}` : 'open',
            !r.resolvedAt && <Btn key="r" kind="ghost" onClick={() => act.run(() => api.resolveReport(r.reportId, note))}>Resolve</Btn>])} />
      </Panel>
      <Panel title="Suspicious devices" hint="From provisioning-rate signals. A signal is a reason to look, not proof.">
        <Rows head={['Device', 'Seen from countries']} empty="None flagged."
          rows={(d?.suspiciousDevices || []).map((s) => [<Device key="d" id={s.deviceId} />, <span key="c" className="flex gap-2">{(s.countries || []).map((c) => <Country key={c} code={c} />)}</span>])} />
      </Panel>
    </div>
  )
}
