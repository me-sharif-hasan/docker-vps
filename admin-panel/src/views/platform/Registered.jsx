import { useCallback, useState } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import ConfirmButton from '../../components/ConfirmButton'
import { Btn, Panel, Rows, Err, CodeLine, inputCls, useDo, when } from '../../components/kit'

const TERMS = { planId: '', days: 30, autoRenew: false, graceDays: 7, note: '' }
const day = (ms) => new Date(ms).toLocaleDateString()

function Terms({ value, onChange, plans }) {
  const set = (k, v) => onChange({ ...value, [k]: v })
  const num = (v) => (v === '' ? '' : Number(v))
  return (
    <div className="flex flex-wrap items-end gap-3">
      {plans && (
        <label className="text-xs text-gray-500">Plan
          <select className={`${inputCls} w-44`} value={value.planId} onChange={(e) => set('planId', e.target.value)}>
            {plans.map((p) => <option key={p.planId} value={p.planId}>{p.name}</option>)}
          </select>
        </label>
      )}
      <label className="text-xs text-gray-500">Days per period
        <input className={`${inputCls} w-28`} inputMode="numeric" value={value.days} onChange={(e) => set('days', num(e.target.value))} />
      </label>
      <label className="text-xs text-gray-500">Grace days
        <input className={`${inputCls} w-24`} inputMode="numeric" value={value.graceDays} onChange={(e) => set('graceDays', num(e.target.value))} />
      </label>
      <label className="flex items-center gap-2 pb-3 text-sm text-navy-700 dark:text-white">
        <input type="checkbox" checked={value.autoRenew} onChange={(e) => set('autoRenew', e.target.checked)} />Auto renew
      </label>
    </div>
  )
}

const state = (a) => {
  if (a.status === 'ended') return 'Ended by you'
  if (a.status === 'expired') return `Ran out ${day(a.periodEnd)}`
  if (a.status === 'grace') return `Grace, stops ${day(a.graceEndsAt)}`
  return a.autoRenew ? `Renews ${day(a.periodEnd)}` : `Until ${day(a.periodEnd)}`
}

function Customer({ c, plans, act }) {
  const [open, setOpen] = useState(false)
  const [terms, setTerms] = useState(TERMS)
  const [link, setLink] = useState(null)
  const chosen = { ...terms, planId: terms.planId || plans[0]?.planId || '' }
  const does = (id, action, on) => act.run(() => api.allowanceAction(id, action, on))
  return (
    <div className="rounded-xl border border-gray-200 p-3 dark:border-white/10">
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto min-w-0">
          <p className="break-all font-bold text-navy-700 dark:text-white">{c.email}</p>
          <p className="text-xs text-gray-500">
            Registered on the {c.registeredOn}{c.usesApp ? ' · uses the app' : ''}
            {c.appServers.map((s) => ` · app server ${s.name} (${s.state})`)}
          </p>
        </div>
        <Btn kind="ghost" onClick={async () => setLink(await act.run(() => api.setupLink(c.accountId)))}>Password link</Btn>
        <Btn onClick={() => setOpen(!open)}>{open ? 'Close' : 'Give a server'}</Btn>
      </div>
      {link && <div className="mt-2"><p className="mb-1 text-xs text-gray-500">Send this to them. Works once, until {when(link.expiresAt)}.</p><CodeLine>{link.url}</CodeLine></div>}
      {open && (
        <div className="mt-3 rounded-xl bg-lightPrimary p-3 dark:bg-white/5">
          <Terms value={chosen} onChange={setTerms} plans={plans} />
          <input className={`${inputCls} mt-2`} placeholder="note, e.g. paid cash (optional)" value={terms.note} onChange={(e) => setTerms({ ...terms, note: e.target.value })} />
          <Btn className="mt-2" disabled={act.busy} onClick={async () => { if (await act.run(() => api.giveServer(c.accountId, chosen))) { setOpen(false); setTerms(TERMS) } }}>Give server</Btn>
        </div>
      )}
      {c.allowances.length > 0 && (
        <div className="mt-2">
          <Rows head={['Plan', 'State', 'Payment', 'Server', '']} rows={c.allowances.map((a) => [
            <span key="p">{a.planName}{a.note && <span className="block text-xs text-gray-500">{a.note}</span>}</span>,
            state(a),
            a.unpaid > 0 ? <b key="u" className="text-red-500">{a.unpaid} unpaid</b> : 'Paid',
            a.server ? `${a.server.name} (${a.server.state})` : 'Not created yet',
            <span key="b" className="flex flex-wrap gap-2">
              {a.unpaid > 0 && <Btn disabled={act.busy} onClick={() => does(a.allowanceId, 'paid')}>Mark paid</Btn>}
              <Btn kind="ghost" disabled={act.busy} onClick={() => does(a.allowanceId, 'extend')}>+{a.days} days</Btn>
              {a.status !== 'ended' && <Btn kind="ghost" disabled={act.busy} onClick={() => does(a.allowanceId, 'autorenew', !a.autoRenew)}>{a.autoRenew ? 'Stop auto renew' : 'Auto renew'}</Btn>}
              {a.status !== 'ended' && <ConfirmButton label="End now" onConfirm={() => does(a.allowanceId, 'end')} />}
            </span>
          ])} />
        </div>
      )}
    </div>
  )
}

function Order({ o, act }) {
  const [terms, setTerms] = useState(TERMS)
  return (
    <div className="rounded-xl border border-gray-200 p-3 dark:border-white/10">
      <p className="break-all font-bold text-navy-700 dark:text-white">{o.email} · {o.planName} · {o.price}</p>
      <p className="mb-2 text-xs text-gray-500">{when(o.createdAt)}{o.message ? ` · ${o.message}` : ''}</p>
      <Terms value={terms} onChange={setTerms} />
      <div className="mt-2 flex gap-2">
        <Btn disabled={act.busy} onClick={() => act.run(() => api.approveOrder(o.orderId, terms))}>Paid, approve</Btn>
        <ConfirmButton label="Reject" onConfirm={() => act.run(() => api.rejectOrder(o.orderId, ''))} />
      </div>
    </div>
  )
}

export default function Registered() {
  const [query, setQuery] = useState('')
  const load = useCallback(() => api.customers(query), [query])
  const { data, error, refresh } = usePolling(load, 30000, [query])
  const act = useDo(refresh)
  const [email, setEmail] = useState('')
  const [added, setAdded] = useState(null)
  const plans = data?.plans || []

  return (
    <div className="space-y-5">
      <Err>{error || act.error}</Err>
      {data?.orders.length > 0 && (
        <Panel title="Orders waiting" hint="Approve once you have the money. The user then creates the server from their web panel.">
          <div className="space-y-3">{data.orders.map((o) => <Order key={o.orderId} o={o} act={act} />)}</div>
        </Panel>
      )}
      <Panel title="Add a user" hint="For someone who pays you in person. You get a link with which they choose a password.">
        <div className="flex flex-wrap gap-2">
          <input className={`${inputCls} max-w-sm`} type="email" placeholder="their email" value={email} onChange={(e) => setEmail(e.target.value)} />
          <Btn disabled={act.busy || !email.includes('@')} onClick={async () => { const r = await act.run(() => api.addCustomer(email)); if (r) { setAdded({ email, ...r.setup }); setEmail('') } }}>Add</Btn>
        </div>
        {added && <div className="mt-2"><p className="mb-1 text-xs text-gray-500">{added.email}: works once, until {when(added.expiresAt)}.</p><CodeLine>{added.url}</CodeLine></div>}
      </Panel>
      <Panel title="Registered users" note={data ? `${data.total} with a confirmed email` : undefined}>
        <input className={`${inputCls} mb-3`} placeholder="search by email" value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="space-y-3">
          {(data?.customers || []).map((c) => <Customer key={c.accountId} c={c} plans={plans} act={act} />)}
          {data && !data.customers.length && <p className="text-sm text-gray-500">Nobody found.</p>}
        </div>
      </Panel>
    </div>
  )
}
