import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import { Btn, Panel, Rows, Err, useDo, when } from '../../components/kit'
import { formatBytes } from '../../utils/format'

const color = { ok: 'text-green-600', never: 'text-amber-600', stale: 'text-amber-600', failing: 'text-red-500' }

export default function Backups() {
  const { data, error, refresh } = usePolling(api.backupsOverview, 20000)
  const act = useDo(refresh)
  if (!data) return <Panel title="Backups">{error ? <Err>{error}</Err> : 'Loading...'}</Panel>
  return (
    <div className="space-y-5">
      <Panel title="Backups" hint={`Every ${data.intervalHours} h, ${data.retention} kept. ${data.failures24h} failure(s) in the last 24 h. Verification ${data.verifyEnabled ? 'on' : 'off'}: it proves the archive is readable, not that a server boots from it.`}>
        <Err>{error || act.error}</Err>
        <Rows head={['Server', 'State', 'Status', 'Last backup', 'Size', 'Verify', 'Error', '']} empty="No saved servers."
          rows={data.rows.map((r) => [r.uuid.slice(0, 8), r.state, <b key="s" className={color[r.status]}>{r.status}</b>, when(r.lastBackupAt), formatBytes(r.lastBackupSizeBytes),
            r.check ? (r.check.ok ? 'readable' : 'FAILED') : '-', r.lastBackupError || '',
            <span key="a" className="flex gap-1"><Btn kind="ghost" onClick={() => act.run(() => api.fleetAction(r.uuid, 'backup'))}>Back up</Btn><Btn kind="ghost" onClick={() => act.run(() => api.fleetAction(r.uuid, 'verify-backup'))}>Verify</Btn></span>])} />
      </Panel>
      <Panel title="Recent failures">
        <Rows head={['When', 'Server', 'Error']} empty="None in the last 24 h." rows={data.recentFailures.map((f) => [when(f.at), String(f.uuid).slice(0, 8), f.error])} />
      </Panel>
    </div>
  )
}
