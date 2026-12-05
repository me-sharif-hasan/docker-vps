import { useState, useCallback } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { api } from '../../api/client'
import Device from '../../components/Device'
import usePolling from '../../hooks/usePolling'
import StatusPill from '../../components/StatusPill'
import { Btn, Panel, Rows, Err, Ok, inputCls, useDo, when } from '../../components/kit'

function Detail({ id, onClose }) {
  const load = useCallback(() => api.user(id), [id])
  const { data, error, refresh } = usePolling(load, 15000, [id])
  const act = useDo(refresh)
  const [msg, setMsg] = useState('')
  const navigate = useNavigate()
  const [draft, setDraft] = useState(null)
  if (!data) return <Panel title="User">{error ? <Err>{error}</Err> : 'Loading...'}</Panel>
  const a = data.account
  return (
    <Panel title={`Account ${a.accountId.slice(0, 8)}`} actions={<Btn kind="ghost" onClick={onClose}>Close</Btn>}>
      <Err>{act.error}</Err><Ok>{msg}</Ok>
      <p className="mb-3 text-sm text-gray-600 dark:text-gray-300">
        Status <b>{a.status}</b> · email {a.email || 'none'}{a.email && !a.emailVerified ? ' (unverified)' : ''} · {a.deviceIds.length} device(s) · {data.sessions} panel session(s)
      </p>
      <div className="mb-4 flex gap-2">
        {a.status === 'deletion_requested' && <Btn onClick={() => act.run(async () => { await api.cancelUserDeletion(id); setMsg('Deletion cancelled') })}>Cancel deletion</Btn>}
        <Btn kind="danger" onClick={() => act.run(async () => { const r = await api.revokeUserSessions(id); setMsg(`Signed out ${r.revoked} session(s)`) })}>Sign out all panel sessions</Btn>
      </div>
      {draft ? (
        <form className="mb-4 space-y-2" onSubmit={(e) => { e.preventDefault(); act.run(async () => { const t = await api.startTicket(id, { ...draft, uuid: draft.uuid || null }); navigate(`/tickets?ticket=${t.ticketId}`) }) }}>
          <input className={inputCls} placeholder="Subject" maxLength={120} value={draft.subject} onChange={(e) => setDraft({ ...draft, subject: e.target.value })} />
          <select className={inputCls} aria-label="About which server" value={draft.uuid} onChange={(e) => setDraft({ ...draft, uuid: e.target.value })}>
            <option value="">Not about one server</option>
            {data.servers.map((s) => <option key={s.uuid} value={s.uuid}>{s.uuid.slice(0, 8)} ({s.host}:{s.sshPort})</option>)}
          </select>
          <textarea className={inputCls} rows={4} maxLength={4000} placeholder="Message (the customer is notified)" value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
          <div className="flex gap-2"><Btn disabled={act.busy || !draft.subject.trim() || !draft.body.trim()}>Send</Btn><Btn type="button" kind="ghost" onClick={() => setDraft(null)}>Cancel</Btn></div>
        </form>
      ) : <Btn className="mb-4" onClick={() => setDraft({ subject: '', body: '', uuid: '' })}>Message this user</Btn>}
      <h5 className="mb-1 font-bold text-navy-700 dark:text-white">Servers</h5>
      <Rows head={['Server', 'State', 'Last backup', 'Backup check', '']} empty="No servers."
        rows={data.servers.map((s) => [s.uuid.slice(0, 8), <StatusPill key="s" status={s.state} />, when(s.lastBackupAt), s.backupCheck ? (s.backupCheck.ok ? 'readable' : `failed: ${s.backupCheck.error}`) : '-',
          <Btn key="b" kind="ghost" onClick={() => act.run(() => api.fleetAction(s.uuid, 'backup'))}>Back up</Btn>])} />
      <h5 className="mb-1 mt-4 font-bold text-navy-700 dark:text-white">Purchases</h5>
      <Rows head={['Device', 'Kind', 'Token tail', 'Active', 'Verified']} empty="None."
        rows={data.purchases.map((p) => [<Device key="d" id={p.deviceId} />, p.kind, p.tokenTail, String(!!p.active), when(p.verifiedAt)])} />
      <h5 className="mb-1 mt-4 font-bold text-navy-700 dark:text-white">Tickets</h5>
      <Rows head={['Subject', 'Status', 'Updated']} empty="None." rows={data.tickets.map((t) => [<button key="t" type="button" className="font-bold text-brand-500" onClick={() => navigate(`/tickets?ticket=${t.ticketId}`)}>{t.subject}</button>, t.status, when(t.updatedAt)])} />
      <h5 className="mb-1 mt-4 font-bold text-navy-700 dark:text-white">Recent activity</h5>
      <Rows head={['When', 'Action', 'Target']} empty="None." rows={data.activity.map((e) => [when(e.at), e.action, e.target || ''])} />
    </Panel>
  )
}

export default function Users() {
  const [params] = useSearchParams()
  const linked = params.get('q') || ''
  const [q, setQ] = useState(linked)
  const [term, setTerm] = useState(linked)
  const [open, setOpen] = useState(linked.length === 36 ? linked : null)
  const load = useCallback(() => api.users(term), [term])
  const { data, error } = usePolling(load, 20000, [term])
  return (
    <div className="space-y-5">
      <Panel title="Users" hint="Search by account id, email, device id or server id.">
        <form className="mb-3 flex gap-2" onSubmit={(e) => { e.preventDefault(); setTerm(q) }}>
          <input className={inputCls} value={q} onChange={(e) => setQ(e.target.value)} placeholder="search" />
          <Btn>Search</Btn>
        </form>
        <Err>{error}</Err>
        <Rows head={['Account', 'Email', 'Status', 'Servers', 'Devices', 'Paid', 'Open tickets', '']} empty="No accounts match."
          rows={(data || []).map((u) => [u.accountId.slice(0, 8), u.email || '-', u.status, u.serverCount, u.deviceCount, u.hasPurchase ? 'yes' : 'no', u.openTickets,
            <Btn key="o" kind="ghost" onClick={() => setOpen(u.accountId)}>Open</Btn>])} />
      </Panel>
      {open && <Detail id={open} onClose={() => setOpen(null)} />}
    </div>
  )
}
