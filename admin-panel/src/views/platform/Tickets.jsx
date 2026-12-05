import { useState, useCallback, lazy, Suspense } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { MdMonitorHeart, MdTerminal } from 'react-icons/md'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import StatusPill from '../../components/StatusPill'
import { Btn, Panel, Rows, Err, Ok, inputCls, useDo, when } from '../../components/kit'

const SupportTerminal = lazy(() => import('../../components/SupportTerminal'))

const PRIORITIES = ['low', 'normal', 'high', 'urgent']
const RANK = { urgent: 0, high: 1, normal: 2, low: 3 }
const TONE = { urgent: 'bg-red-50 text-red-600', high: 'bg-amber-50 text-amber-600', normal: 'bg-gray-100 text-gray-600 dark:bg-white/10 dark:text-white', low: 'bg-gray-100 text-gray-400 dark:bg-white/5' }
const LEVEL = { ok: 'text-green-600', warn: 'text-amber-600', bad: 'text-red-600' }

const CANNED = [
  ['Looking into it', 'Thanks for the report. I am looking at your server now and will write back here.'],
  ['Restarted', 'I restarted your server and it is answering again. Please try once more and tell me if the problem is still there.'],
  ['Need details', 'Could you tell me what you were doing when this happened, the exact error text, and roughly what time it was?'],
  ['Allow terminal', 'To look inside your server I need your permission. On this ticket, press "Allow for 24 hours". You can remove it at any time.'],
  ['Disk full', 'Your disk is nearly full, which stops services from writing. Removing old logs or unused files will fix it. I can help if you allow terminal access on this ticket.']
]

const VIEWS = [
  ['reply', 'Needs reply', (t) => t.needsReply],
  ['open', 'Open', (t) => t.status === 'open'],
  ['urgent', 'Urgent and high', (t) => t.status === 'open' && (t.priority === 'urgent' || t.priority === 'high')],
  ['unassigned', 'Unassigned', (t) => t.status === 'open' && !t.assignee],
  ['closed', 'Closed', (t) => t.status === 'closed']
]

const Priority = ({ value }) => <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-bold capitalize ${TONE[value]}`}>{value}</span>
const Heading = ({ children }) => <h5 className="mb-1 mt-4 font-bold text-navy-700 dark:text-white">{children}</h5>
const who = (t) => t.email || String(t.accountId).slice(0, 8)

function Conversation({ t, act }) {
  const [mode, setMode] = useState('reply')
  const [body, setBody] = useState('')
  const private_ = mode === 'note'
  const items = [...t.messages, ...t.notes.map((n) => ({ ...n, from: 'note', adminId: n.by }))].sort((a, b) => a.at - b.at)
  const style = { admin: 'ml-8 bg-blue-50 dark:bg-white/10', user: 'mr-8 bg-lightPrimary dark:bg-white/5', note: 'ml-8 border border-dashed border-amber-400 bg-amber-50 dark:bg-amber-500/10' }
  const send = () => act.run(async () => { await (private_ ? api.noteTicket(t.ticketId, body) : api.replyTicket(t.ticketId, body)); setBody('') })
  return (
    <Panel title={t.subject} note={`${who(t)} · opened ${when(t.createdAt)} · ${t.status}`}>
      <ul className="mb-4 space-y-2">
        {items.map((m, i) => (
          <li key={i} className={`rounded-lg p-3 text-sm text-navy-700 dark:text-white ${style[m.from]}`}>
            <div className="mb-1 text-xs text-gray-500">{m.from === 'user' ? 'Customer' : m.from === 'note' ? `Private note by ${m.adminId}` : `Support${m.adminId ? ` (${m.adminId})` : ''}`} · {when(m.at)}</div>
            <div className="whitespace-pre-wrap break-words">{m.body}</div>
          </li>
        ))}
      </ul>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex gap-1 rounded-2xl border border-gray-200 p-1 dark:border-white/10 dark:bg-black/25" role="tablist">
          {[['reply', 'Reply to customer'], ['note', 'Private note']].map(([id, name]) => (
            <button key={id} type="button" role="tab" aria-selected={mode === id} onClick={() => setMode(id)} className={`nav-item !py-1.5 ${mode === id ? 'active' : ''}`}>{name}</button>
          ))}
        </div>
        {!private_ && (
          <select className={`${inputCls} !w-auto`} value="" aria-label="Insert a saved reply" onChange={(e) => { const c = CANNED.find(([n]) => n === e.target.value); if (c) setBody((b) => (b ? `${b}\n\n${c[1]}` : c[1])) }}>
            <option value="">Saved replies...</option>
            {CANNED.map(([n]) => <option key={n} value={n}>{n}</option>)}
          </select>
        )}
      </div>
      <textarea className={inputCls} rows={4} maxLength={4000} value={body} onChange={(e) => setBody(e.target.value)} placeholder={private_ ? 'Only support sees this' : 'The customer is notified'} />
      <div className="mt-3 flex justify-end"><Btn className="min-w-[9rem]" disabled={!body.trim() || act.busy} onClick={send}>{private_ ? 'Save note' : 'Send reply'}</Btn></div>
    </Panel>
  )
}

function ServerTools({ t, s, act, setMsg }) {
  const [report, setReport] = useState(null)
  const [terminal, setTerminal] = useState(false)
  const [armed, setArmed] = useState(null)
  const saved = s.kind !== 'lab'
  const running = s.status === 'running'
  const about = t.uuid === s.uuid
  const diagnose = () => act.run(async () => setReport(await api.diagnoseServer(t.ticketId, s.uuid)))
  // Anything that interrupts the customer takes a second press.
  const repair = (action, interrupts) => () => {
    if (interrupts && armed !== action) return setArmed(action)
    setArmed(null)
    act.run(async () => { const r = await api.fixServer(t.ticketId, s.uuid, action); setMsg(`Done: ${r.done}. The customer was told.`); setReport(await api.diagnoseServer(t.ticketId, s.uuid)) })
  }
  const label = (action, text) => (armed === action ? `Press again: ${text.toLowerCase()}` : text)
  return (
    <div className="mb-3 rounded-xl border border-gray-200 p-3 dark:border-white/10">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-sm text-navy-700 dark:text-white">
        <b>{s.name || s.uuid.slice(0, 8)}</b><StatusPill status={s.status} />
        <span className="font-mono text-xs text-gray-500">{s.host}:{s.sshPort}</span>
        {about && <span className="text-xs font-bold text-brand-500">This ticket</span>}
      </div>
      <div className="mt-3 flex flex-wrap gap-2.5">
        <Btn kind="ghost" icon={MdMonitorHeart} disabled={act.busy} onClick={diagnose}>Run check</Btn>
        {saved && !running && <Btn kind="ghost" disabled={act.busy} onClick={repair('start')}>Start</Btn>}
        {saved && running && <Btn kind="ghost" disabled={act.busy} onClick={repair('restart', true)}>{label('restart', 'Restart')}</Btn>}
        {saved && running && <Btn kind="ghost" disabled={act.busy} onClick={repair('repair-keys')}>Repair SSH keys</Btn>}
        {saved && <Btn kind="ghost" disabled={act.busy} onClick={repair('backup')}>Back up now</Btn>}
        {saved && running && <Btn kind="danger" disabled={act.busy} onClick={repair('stop', true)}>{label('stop', 'Stop')}</Btn>}
        {about && running && t.supportAccessUntil && !terminal && <Btn icon={MdTerminal} onClick={() => setTerminal(true)}>Open terminal</Btn>}
      </div>
      {about && <p className="mt-2 text-xs text-gray-500">{t.supportAccessUntil ? `Customer allows a terminal until ${when(t.supportAccessUntil)}.` : 'No terminal: the customer has not allowed it on this ticket.'}</p>}
      {report && (
        <div className="mt-3">
          <ul className="space-y-1 text-sm">
            {report.checks.map((c) => (
              <li key={c.name} className="flex gap-2">
                <span className={`w-12 shrink-0 text-xs font-bold uppercase ${LEVEL[c.level]}`}>{c.level}</span>
                <span className="w-40 shrink-0 text-gray-500">{c.name}</span>
                <span className="break-words text-navy-700 dark:text-white">{c.detail}</span>
              </li>
            ))}
          </ul>
          {report.processes.length > 0 && <p className="mt-2 text-xs text-gray-500">Most memory: {report.processes.map((p) => `${p.name} ${p.memMb} MB`).join(' · ')}</p>}
        </div>
      )}
      {terminal && <div className="mt-3"><Suspense fallback="Loading..."><SupportTerminal ticketId={t.ticketId} onClose={() => setTerminal(false)} /></Suspense></div>}
    </div>
  )
}

function Ticket({ id, onClose, onChange }) {
  const load = useCallback(() => api.ticket(id), [id])
  const { data: t, error, refresh } = usePolling(load, 15000, [id])
  const act = useDo(async () => { await refresh(); onChange() })
  const [msg, setMsg] = useState('')
  if (!t || t.ticketId !== id) return <Panel title="Ticket" actions={<Btn kind="ghost" onClick={onClose}>Back</Btn>}>{error ? <Err>{error}</Err> : 'Loading...'}</Panel>
  const c = t.customer
  // The ticket's own server first.
  const servers = [...t.servers].sort((a, b) => (b.uuid === t.uuid) - (a.uuid === t.uuid))
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Btn kind="ghost" onClick={onClose}>Back</Btn>
        <span className="flex-1" />
        <select className={`${inputCls} !w-auto`} value={t.priority} aria-label="Priority" onChange={(e) => act.run(() => api.triageTicket(id, { priority: e.target.value }))}>
          {PRIORITIES.map((p) => <option key={p} value={p}>{p} priority</option>)}
        </select>
        <Btn kind="ghost" onClick={() => act.run(async () => { const me = await api.me(); await api.triageTicket(id, { assignee: t.assignee === me.username ? null : me.username }) })}>{t.assignee ? `Assigned to ${t.assignee}` : 'Assign to me'}</Btn>
        <Btn kind="ghost" onClick={() => act.run(() => api.setTicketStatus(id, t.status === 'open' ? 'closed' : 'open'))}>{t.status === 'open' ? 'Close ticket' : 'Reopen'}</Btn>
      </div>
      <Err>{act.error || error}</Err><Ok>{msg}</Ok>
      <div className="grid gap-4 xl:grid-cols-5">
        <div className="xl:col-span-3"><Conversation t={t} act={act} /></div>
        <div className="space-y-4 xl:col-span-2">
          <Panel title="Customer">
            {c ? (
              <p className="text-sm text-gray-600 dark:text-gray-300">
                <b>{c.email || 'No email'}</b> · {c.status}<br />
                Plan {c.plan || 'none'} · {c.hasPurchase ? 'has a purchase' : 'no purchase'} · {c.devices} device(s) · {c.otherTickets} ticket(s)<br />
                Since {when(c.createdAt)} · <Link className="font-bold text-brand-500" to={`/users?q=${c.accountId}`}>Open in Users</Link>
              </p>
            ) : <p className="text-sm text-gray-500">This account no longer exists.</p>}
            <Heading>Recent activity</Heading>
            <div className="max-h-48 overflow-y-auto"><Rows head={['When', 'What']} empty="None." rows={(t.activity || []).map((e) => [when(e.at), e.action])} /></div>
          </Panel>
          <Panel title="Servers" hint="Repairs never erase data, and each one is listed in the customer's own activity.">
            {servers.length === 0 && <p className="text-sm text-gray-500">No servers.</p>}
            {servers.map((s) => <ServerTools key={s.uuid} t={t} s={s} act={act} setMsg={setMsg} />)}
          </Panel>
        </div>
      </div>
    </div>
  )
}

export default function Tickets() {
  const [params, setParams] = useSearchParams()
  const open = params.get('ticket')
  const [view, setView] = useState('reply')
  const [q, setQ] = useState('')
  const load = useCallback(() => api.tickets(), [])
  const { data, error, refresh } = usePolling(load, 20000, [])
  if (open) return <Ticket key={open} id={open} onClose={() => setParams({})} onChange={refresh} />
  const all = data || []
  const match = VIEWS.find(([id]) => id === view)[2]
  const needle = q.trim().toLowerCase()
  const shown = all.filter(match)
    .filter((t) => !needle || [t.subject, t.email, t.accountId, t.uuid, t.assignee].some((v) => String(v || '').toLowerCase().includes(needle)))
    // Most urgent first, then whoever has waited longest.
    .sort((a, b) => (view === 'closed' ? b.updatedAt - a.updatedAt : RANK[a.priority] - RANK[b.priority] || a.updatedAt - b.updatedAt))
  return (
    <Panel title="Support desk" hint="Open a ticket to see the customer, check their server and repair it. To write to someone first, use Users." actions={<input className={`${inputCls} !w-56`} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" aria-label="Search tickets" />}>
      <div className="mb-4 flex flex-wrap gap-2.5">
        {VIEWS.map(([id, name, f]) => <Btn key={id} kind={view === id ? 'primary' : 'ghost'} icon={false} onClick={() => setView(id)}>{name} ({all.filter(f).length})</Btn>)}
      </div>
      <Err>{error}</Err>
      <Rows head={['Priority', 'Subject', 'Customer', 'Assigned', view === 'closed' ? 'Closed' : 'Waiting since', '']} empty={view === 'reply' ? 'Nobody is waiting for a reply.' : 'No tickets here.'}
        rows={shown.map((t) => [<Priority key="p" value={t.priority} />, t.subject, who(t), t.assignee || '-', when(t.updatedAt), <Btn key="o" kind="ghost" onClick={() => setParams({ ticket: t.ticketId })}>Open</Btn>])} />
    </Panel>
  )
}
