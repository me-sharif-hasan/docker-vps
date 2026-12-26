import { useState } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import ConfirmButton from '../../components/ConfirmButton'
import DatabaseConfig from './DatabaseConfig'
import { Btn, Panel, Rows, Err, inputCls, useDo, when } from '../../components/kit'

const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`

const Stat = ({ label, value }) => (
  <div className="rounded-xl bg-lightPrimary p-3 dark:bg-white/10">
    <p className="text-xs font-bold uppercase text-gray-500">{label}</p>
    <p className="text-xl font-bold text-navy-700 dark:text-white">{value}</p>
  </div>
)

export default function Databases() {
  const { data, error, refresh } = usePolling(api.databases, 10000)
  const act = useDo(refresh)
  const [open, setOpen] = useState(null)
  const [ban, setBan] = useState(null)
  const items = data?.items || []
  const shown = items.find((d) => d.id === open)

  return (
    <div className="space-y-5">
      <Err>{error || act.error}</Err>
      <Panel title="Databases" note={data && !data.available ? 'Creation is off: set the address and switch it on below.' : undefined}>
        <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-6">
          <Stat label="Total" value={data?.stats.total ?? '-'} />
          <Stat label="Free" value={data?.stats.free ?? '-'} />
          <Stat label="Builder" value={data?.stats.builder ?? '-'} />
          <Stat label="Limited" value={data?.stats.blocked ?? '-'} />
          <Stat label="Data used" value={data ? mb(data.stats.usedBytes) : '-'} />
          <Stat label="Connections" value={data?.server ? `${data.server.openConnections}/${data.server.maxConnections}` : '-'} />
        </div>
        <Rows head={['Database', 'Owner', 'Plan', 'State', 'Used', 'Open', 'Last used', '']} empty="No databases yet."
          rows={items.map((d) => [
            d.database,
            <span key="o">{d.email || d.accountId.slice(0, 8)}{d.banned && <b className="ml-1 text-red-500">BANNED</b>}</span>,
            d.tier,
            d.reason ? `${d.state} (${d.reason})` : d.state,
            `${mb(d.usedBytes)} / ${mb(d.limitBytes)}`,
            d.connections.length,
            when(d.lastActiveAt),
            <span key="a" className="flex flex-wrap gap-2">
              <Btn kind="ghost" onClick={() => setOpen(open === d.id ? null : d.id)}>Connections</Btn>
              {d.state === 'suspended' || d.reason === 'idle'
                ? <Btn kind="ghost" onClick={() => act.run(() => api.resumeDatabase(d.id))}>Resume</Btn>
                : <Btn kind="ghost" onClick={() => act.run(() => api.suspendDatabase(d.id))}>Suspend</Btn>}
              <Btn kind="danger" onClick={() => setBan({ id: d.id, reason: '', everywhere: false, remove: false })}>Ban</Btn>
              <ConfirmButton label="Delete" onConfirm={() => act.run(() => api.deleteDatabase(d.id))} />
            </span>
          ])} />
      </Panel>

      {shown && (
        <Panel title={`Connections to ${shown.database}`} hint="Query text is not shown: it holds the owner's data."
          actions={<Btn kind="ghost" onClick={() => setOpen(null)}>Close</Btn>}>
          <Rows head={['Process', 'From', 'Application', 'State', 'Since', '']} empty="Nothing is connected."
            rows={shown.connections.map((c) => [c.pid, c.client || 'local', c.application || '-', c.state, when(c.since),
              <ConfirmButton key="k" label="Close connection" onConfirm={() => act.run(() => api.closeDatabaseConnection(shown.id, c.pid))} />])} />
        </Panel>
      )}

      {ban && (
        <Panel title={`Ban the owner of ${ban.id}`} actions={<Btn kind="ghost" onClick={() => setBan(null)}>Cancel</Btn>}>
          <input className={`${inputCls} mb-3`} placeholder="Reason" value={ban.reason} onChange={(e) => setBan({ ...ban, reason: e.target.value })} />
          {[['everywhere', 'Also ban their devices and address from labs'], ['remove', 'Delete their data now']].map(([key, label]) => (
            <label key={key} className="mb-2 flex items-center gap-2 text-sm text-navy-700 dark:text-white">
              <input type="checkbox" checked={ban[key]} onChange={(e) => setBan({ ...ban, [key]: e.target.checked })} />{label}
            </label>
          ))}
          <ConfirmButton label="Block owner" onConfirm={() => act.run(async () => { await api.banDatabase(ban.id, ban); setBan(null) })} />
        </Panel>
      )}

      <Panel title="Banned from databases">
        <Rows head={['Owner', 'Reason', 'When', '']} empty="Nobody is banned."
          rows={(data?.bans || []).map((b) => [b.email || b.accountId, b.reason || '-', when(b.at),
            <Btn key="u" kind="ghost" onClick={() => act.run(() => api.unbanDatabase(b.accountId))}>Unblock</Btn>])} />
      </Panel>

      {data && <DatabaseConfig config={data.config} mailConfigured={data.mailConfigured} version={data.server?.version} onSaved={refresh} />}
    </div>
  )
}
