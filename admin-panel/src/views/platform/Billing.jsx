import { useState } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import ConfirmButton from '../../components/ConfirmButton'
import Device from '../../components/Device'
import { Btn, Panel, Rows, Err, inputCls, useDo, when } from '../../components/kit'

export default function Billing() {
  const ledger = usePolling(api.ledger, 30000)
  const grants = usePolling(api.grants, 30000)
  const refresh = async () => { await ledger.refresh(); await grants.refresh() }
  const act = useDo(refresh)
  const [g, setG] = useState({ deviceId: '', days: 7, reason: '' })
  return (
    <div className="space-y-5">
      <Err>{ledger.error || grants.error || act.error}</Err>
      <Panel title="Purchases" hint="Only the last 6 characters of a purchase token are ever shown. Refunds appear here only after the periodic re-verification notices them.">
        <Rows head={['Device', 'Kind', 'Product', 'Token tail', 'Active', 'Expires', 'Verified']} empty="No verified purchases."
          rows={(ledger.data || []).map((p) => [<Device key="d" id={p.deviceId} />, p.kind, p.productId || '-', p.tokenTail, String(!!p.active), when(p.expiryTimeMillis), when(p.verifiedAt)])} />
      </Panel>
      <Panel title="Manual grants" hint="Free time for a device (goodwill, outage credit). A reason is required and is audited.">
        <div className="mb-3 grid grid-cols-1 gap-2 md:grid-cols-4">
          <input className={inputCls} placeholder="device id" value={g.deviceId} onChange={(e) => setG({ ...g, deviceId: e.target.value })} />
          <input className={inputCls} placeholder="days" inputMode="numeric" value={g.days} onChange={(e) => setG({ ...g, days: Number(e.target.value) || '' })} />
          <input className={inputCls} placeholder="reason" value={g.reason} onChange={(e) => setG({ ...g, reason: e.target.value })} />
          <Btn onClick={() => act.run(() => api.createGrant(g))}>Grant</Btn>
        </div>
        <Rows head={['Device', 'Until', 'Reason', 'By', 'Status', '']} empty="No grants."
          rows={(grants.data || []).map((x) => [<Device key="d" id={x.deviceId} />, when(x.expiresAt), x.reason, x.grantedBy, x.revokedAt ? 'revoked' : x.expiresAt < Date.now() ? 'expired' : 'active',
            !x.revokedAt && <ConfirmButton key="r" label="Revoke" onConfirm={() => act.run(() => api.revokeGrant(x.grantId))} />])} />
      </Panel>
    </div>
  )
}
