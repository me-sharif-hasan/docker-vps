import { useState, useCallback } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import { Btn, Panel, Rows, Err, inputCls, useDo, when } from '../../components/kit'

function Thread({ id, onClose, onChange }) {
  const load = useCallback(() => api.ticket(id), [id])
  const { data: t, error, refresh } = usePolling(load, 15000, [id])
  const act = useDo(async () => { await refresh(); onChange() })
  const [body, setBody] = useState('')
  if (!t) return <Panel title="Ticket">{error ? <Err>{error}</Err> : 'Loading...'}</Panel>
  return (
    <Panel title={t.subject} actions={<><Btn kind="ghost" onClick={() => act.run(() => api.setTicketStatus(id, t.status === 'open' ? 'closed' : 'open'))}>{t.status === 'open' ? 'Close' : 'Reopen'}</Btn><Btn kind="ghost" onClick={onClose}>Back</Btn></>}>
      <Err>{act.error}</Err>
      <p className="mb-3 text-xs text-gray-500">Account {t.accountId.slice(0, 8)} · {t.status}</p>
      <ul className="mb-4 space-y-2">
        {t.messages.map((m, i) => (
          <li key={i} className={`rounded-lg p-3 text-sm ${m.from === 'admin' ? 'bg-blue-50 dark:bg-white/10' : 'bg-lightPrimary dark:bg-white/5'} text-navy-700 dark:text-white`}>
            <div className="mb-1 text-xs text-gray-500">{m.from === 'admin' ? 'Support' : 'User'} · {when(m.at)}</div>
            <div className="whitespace-pre-wrap break-words">{m.body}</div>
          </li>
        ))}
      </ul>
      <textarea className={inputCls} rows={4} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Reply (the user is notified)" />
      <Btn className="mt-2" disabled={!body.trim() || act.busy} onClick={() => act.run(async () => { await api.replyTicket(id, body); setBody('') })}>Send reply</Btn>
    </Panel>
  )
}

export default function Tickets() {
  const [status, setStatus] = useState('open')
  const [open, setOpen] = useState(null)
  const load = useCallback(() => api.tickets(status), [status])
  const { data, error, refresh } = usePolling(load, 20000, [status])
  if (open) return <Thread id={open} onClose={() => setOpen(null)} onChange={refresh} />
  return (
    <Panel title="Support tickets" actions={<select className={inputCls} value={status} onChange={(e) => setStatus(e.target.value)}><option value="open">Open</option><option value="closed">Closed</option><option value="">All</option></select>}>
      <Err>{error}</Err>
      <Rows head={['Subject', 'Account', 'Status', 'Updated', '']} empty="No tickets."
        rows={(data || []).map((t) => [t.subject, String(t.accountId).slice(0, 8), t.status, when(t.updatedAt), <Btn key="o" kind="ghost" onClick={() => setOpen(t.ticketId)}>Open</Btn>])} />
    </Panel>
  )
}
