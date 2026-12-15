import { useState } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import StatusPill from '../../components/StatusPill'
import ConfirmButton from '../../components/ConfirmButton'
import { Btn, Panel, Rows, Err, inputCls, useDo, when } from '../../components/kit'

export default function Fleet() {
  const { data, error, refresh } = usePolling(api.fleet, 10000)
  const act = useDo(refresh)
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const servers = (data?.servers || []).filter((s) => !q || [s.name, s.email, s.uuid, s.deviceId].some((v) => v && v.toLowerCase().includes(q)))
  return (
    <div className="space-y-5">
      <Err>{error || act.error}</Err>
      <Panel title="Saved servers" hint="Suspend keeps the data but stops the server and blocks start, restore and reinstall.">
        <input className={`${inputCls} mb-3`} type="search" aria-label="Search servers" placeholder="search by email, server name or ID" value={query} onChange={(e) => setQuery(e.target.value)} />
        <Rows head={['Server', 'Host', 'Email', 'State', 'Limits', 'Last backup', 'Backup status', 'Actions']} empty={q ? 'No server matches.' : 'No saved servers.'}
          rows={servers.map((s) => [
            s.name ? `${s.name} (${s.uuid.slice(0, 8)})` : s.uuid.slice(0, 8), s.hostName || 'Master', s.email || (s.accountId ? `no email (${s.accountId.slice(0, 8)})` : (s.owner ? `API: ${s.owner}` : '-')), <StatusPill key="st" status={s.state} />,
            s.limits ? `${s.limits.memoryMb} MB / ${s.limits.disk}` : 'built-in',
            when(s.lastBackupAt), s.lastBackupError ? `FAILING: ${s.lastBackupError}` : s.backupCheck ? (s.backupCheck.ok ? 'verified readable' : 'verify failed') : '-',
            <span key="a" className="flex flex-wrap gap-2">
              {s.state === 'suspended'
                ? <Btn kind="ghost" onClick={() => act.run(() => api.fleetAction(s.uuid, 'unsuspend'))}>Unsuspend</Btn>
                : <ConfirmButton label="Suspend" onConfirm={() => act.run(() => api.fleetAction(s.uuid, 'suspend'))} />}
              <Btn kind="ghost" disabled={s.state === 'suspended'} onClick={() => act.run(() => api.fleetAction(s.uuid, 'start'))}>Start</Btn>
              <Btn kind="ghost" disabled={s.state === 'suspended'} onClick={() => act.run(() => api.fleetAction(s.uuid, 'restart'))}>Restart</Btn>
              {s.state === 'running' && <ConfirmButton label="Stop" onConfirm={() => act.run(() => api.fleetAction(s.uuid, 'stop'))} />}
              <Btn kind="ghost" onClick={() => act.run(() => api.fleetAction(s.uuid, 'backup'))}>Back up</Btn>
              <Btn kind="ghost" onClick={() => act.run(() => api.fleetAction(s.uuid, 'verify-backup'))}>Verify backup</Btn>
            </span>])} />
      </Panel>
      <Panel title="Free labs">
        <Rows head={['Lab', 'Host', 'State', 'SSH port', 'Started', 'Expires']} empty="No free labs running."
          rows={(data?.labs || []).map((l) => [l.uuid.slice(0, 8), l.hostName || 'Master', <StatusPill key="s" status={l.state} />, l.sshPort, when(l.createdAt), when(l.expiresAt)])} />
      </Panel>
    </div>
  )
}
