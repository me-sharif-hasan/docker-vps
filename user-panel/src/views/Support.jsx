import React, { useCallback, useState } from 'react'
import { Link, Route, Routes, useNavigate, useParams } from 'react-router-dom'
import { api } from '../api/client'
import Card from '../components/Card'
import useLoad from '../components/useLoad'
import { Badge, Button, Field, Notice, inputClass, useAction } from '../components/ui'
import { fmtDate } from '../format'

function List () {
  const { data, error, loading } = useLoad(api.tickets)
  if (loading) return <p className="text-gray-700">Loading…</p>
  return (
    <Card title="Support" actions={<Link to="/support/new" className="bg-brand-500 text-white rounded-lg px-4 py-2 text-sm font-medium">New ticket</Link>}>
      {error && <Notice kind="error">{error}</Notice>}
      {data?.length === 0 && <p className="text-gray-700 text-sm">No tickets. Open one if something is wrong with your server.</p>}
      <ul className="divide-y divide-gray-100">
        {(data || []).map((t) => (
          <li key={t.ticketId} className="py-3">
            <Link to={`/support/${t.ticketId}`} className="flex items-center gap-3 text-sm">
              <span className="font-medium text-navy-700">{t.subject}</span>
              <Badge status={t.status} />
              <span className="ml-auto text-gray-700">{fmtDate(t.updatedAt)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  )
}

function New ({ servers }) {
  const navigate = useNavigate()
  const { busy, error, run } = useAction()
  const [subject, setSubject] = useState(''); const [body, setBody] = useState(''); const [uuid, setUuid] = useState('')
  const submit = async (e) => { e.preventDefault(); const t = await run(() => api.openTicket(subject, body, uuid)); if (t) navigate(`/support/${t.ticketId}`) }
  return (
    <Card title="New ticket">
      <form onSubmit={submit}>
        <Field label="Subject"><input className={inputClass} value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={140} /></Field>
        <Field label="About which server?">
          <select className={inputClass} value={uuid} onChange={(e) => setUuid(e.target.value)}>
            <option value="">Not about one server</option>
            {servers.map((s) => <option key={s.uuid} value={s.uuid}>{s.host}:{s.sshPort}</option>)}
          </select>
        </Field>
        <Field label="What is happening?" hint="Do not include passwords or private keys."><textarea className={inputClass} rows={6} value={body} onChange={(e) => setBody(e.target.value)} maxLength={4200} /></Field>
        {error && <Notice kind="error">{error}</Notice>}
        <Button disabled={busy || !subject.trim() || !body.trim()}>{busy ? 'Sending…' : 'Open ticket'}</Button>
      </form>
    </Card>
  )
}

function Thread () {
  const { id } = useParams()
  const load = useCallback(() => api.ticket(id), [id])
  const { data: t, error, loading, reload } = useLoad(load, { pollMs: 20000 })
  const [body, setBody] = useState('')
  const reply = useAction(); const close = useAction()
  if (loading) return <p className="text-gray-700">Loading…</p>
  if (error) return <Notice kind="error">{error}</Notice>
  return (
    <div className="space-y-4">
      <Link to="/support" className="text-sm text-brand-500">← Support</Link>
      <Card title={t.subject} actions={<><Badge status={t.status} />{t.status === 'open' && <Button variant="ghost" disabled={close.busy} onClick={() => close.run(async () => { await api.closeTicket(id); await reload() })}>Close</Button>}</>}>
        <ul className="space-y-3">
          {t.messages.map((m, i) => (
            <li key={i} className={`rounded-lg p-3 text-sm ${m.from === 'admin' ? 'bg-blue-50' : 'bg-gray-50'}`}>
              <div className="text-xs text-gray-600 mb-1">{m.from === 'admin' ? 'Support' : 'You'} · {fmtDate(m.at)}</div>
              <div className="text-navy-700 whitespace-pre-wrap break-words">{m.body}</div>
            </li>
          ))}
        </ul>
      </Card>
      <Card>
        <Field label="Reply"><textarea className={inputClass} rows={4} value={body} onChange={(e) => setBody(e.target.value)} maxLength={4200} /></Field>
        {reply.error && <Notice kind="error">{reply.error}</Notice>}
        <Button disabled={reply.busy || !body.trim()} onClick={() => reply.run(async () => { await api.replyTicket(id, body); setBody(''); await reload() })}>Send</Button>
      </Card>
    </div>
  )
}

export default function Support ({ servers }) {
  return (
    <Routes>
      <Route index element={<List />} />
      <Route path="new" element={<New servers={servers} />} />
      <Route path=":id" element={<Thread />} />
    </Routes>
  )
}
