import React, { useCallback, useState } from 'react'
import { Link, Route, Routes, useNavigate, useParams } from 'react-router-dom'
import { api } from '../api/client'
import Card from '../components/Card'
import useLoad from '../components/useLoad'
import { Badge, Button, Field, Notice, inputClass, useAction, Loading, PageHeader, buttonClass } from '../components/ui'
import { fmtDate, serverName } from '../format'

function List () {
  const { data, error, loading } = useLoad(api.tickets)
  if (loading) return <Loading />
  return (
    <div>
    <PageHeader eyebrow="We read every ticket" title="Support"><Link to="/support/new" className={buttonClass()}>New ticket</Link></PageHeader>
    <Card>
      {error && <Notice kind="error">{error}</Notice>}
      {data?.length === 0 && <p className="text-muted text-sm">No tickets. Open one if something is wrong with your server.</p>}
      <ul className="divide-y divide-line">
        {(data || []).map((t) => (
          <li key={t.ticketId} className="py-3">
            <Link to={`/support/${t.ticketId}`} className="flex items-center gap-3 text-sm">
              <span className="font-medium text-text">{t.subject}</span>
              <Badge status={t.status} />
              <span className="ml-auto text-muted">{fmtDate(t.updatedAt)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
    </div>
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
            {servers.map((s) => <option key={s.uuid} value={s.uuid}>{serverName(s)} ({s.host}:{s.sshPort})</option>)}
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
  const reply = useAction(); const close = useAction(); const access = useAction()
  if (loading) return <Loading />
  if (error) return <Notice kind="error">{error}</Notice>
  return (
    <div className="space-y-4">
      <Link to="/support" className="text-sm text-gold">← Support</Link>
      <Card title={t.subject} actions={<><Badge status={t.status} />{t.status === 'open' && <Button variant="ghost" disabled={close.busy} onClick={() => close.run(async () => { await api.closeTicket(id); await reload() })}>Close</Button>}</>}>
        <ul className="space-y-3">
          {t.messages.map((m, i) => (
            <li key={i} className={`rounded-lg p-3 text-sm ${m.from === 'admin' ? 'mr-8 border border-gold/30 bg-gold/5' : 'ml-8 border border-line bg-white/[0.045] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]'}`}>
              <div className="text-xs text-faint mb-1">{m.from === 'admin' ? 'Support' : 'You'} · {fmtDate(m.at)}</div>
              <div className="text-text whitespace-pre-wrap break-words">{m.body}</div>
            </li>
          ))}
        </ul>
      </Card>
      {t.uuid && t.status === 'open' && (
        <Card title="Terminal access for support">
          <p className="text-sm text-muted">{t.supportAccessUntil
            ? `Support may open a terminal on this server until ${fmtDate(t.supportAccessUntil)}. You are notified when they do, and it is listed under Activity.`
            : 'Support cannot open a terminal on your server unless you allow it here. A terminal gives full control of the server, including your files. Permission lasts 24 hours and ends when the ticket is closed.'}</p>
          {access.error && <Notice kind="error">{access.error}</Notice>}
          <div className="mt-3">
            <Button variant={t.supportAccessUntil ? 'danger' : 'ghost'} disabled={access.busy}
              onClick={() => access.run(async () => { await api.ticketAccess(id, !t.supportAccessUntil); await reload() })}>
              {t.supportAccessUntil ? 'Remove access now' : 'Allow for 24 hours'}
            </Button>
          </div>
        </Card>
      )}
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
