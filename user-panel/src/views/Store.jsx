import React, { useState } from 'react'
import { Link } from 'react-router-dom'
import { MdAddShoppingCart, MdDns, MdReceiptLong, MdRocketLaunch } from 'react-icons/md'
import { api } from '../api/client'
import Card from '../components/Card'
import useLoad from '../components/useLoad'
import { Button, Empty, Field, Loading, Notice, PageHeader, buttonClass, useAction } from '../components/ui'
import { fmtDate } from '../format'

const STATUS = { active: 'Active', grace: 'Period ended, renew soon', expired: 'Ended', ended: 'Ended' }
const ORDER = { pending: 'Waiting for confirmation', approved: 'Approved', rejected: 'Not accepted', cancelled: 'Cancelled' }

function Mine ({ items, reload, onCreated }) {
  const make = useAction()
  const create = (id) => make.run(async () => { await api.createServer(id); await reload(); await onCreated() })
  return (
    <Card title="Your plans" icon={MdDns}>
      {make.error && <Notice kind="error">{make.error}</Notice>}
      {make.busy && <Notice>Creating your server. This takes up to a minute, keep this page open.</Notice>}
      <ul className="space-y-2">
        {items.map((a) => (
          <li key={a.allowanceId} className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-white/[0.045] p-3">
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold">{a.planName}</span>
              <span className="block text-xs text-muted">
                {STATUS[a.status]} · {a.status === 'grace' ? `stops on ${fmtDate(a.graceEndsAt)}` : a.autoRenew ? `renews on ${fmtDate(a.periodEnd)}` : `runs until ${fmtDate(a.periodEnd)}`}
              </span>
              {a.paymentDue && <span className="block text-xs text-gold">Payment due for the current period.</span>}
            </span>
            {(a.status === 'active' || a.status === 'grace') && (a.hasServer
              ? <Link to="/" className={buttonClass('ghost')}>Open server</Link>
              : <Button icon={MdRocketLaunch} disabled={make.busy} onClick={() => create(a.allowanceId)}>Create server</Button>)}
          </li>
        ))}
      </ul>
    </Card>
  )
}

export default function Store ({ onCreated }) {
  const { data, error, loading, reload } = useLoad(api.store, { pollMs: 30000 })
  const act = useAction()
  const [chosen, setChosen] = useState('')
  const [message, setMessage] = useState('')

  if (loading) return <Loading />
  if (!data) return <Notice kind="error">{error}</Notice>

  const order = async (planId) => {
    const done = await act.run(() => api.order(planId, message))
    if (done) { setChosen(''); setMessage(''); await reload() }
  }
  const planName = (id) => data.plans.find((p) => p.planId === id)?.name || id

  return (
    <div className="space-y-5">
      <PageHeader eyebrow="Plans" title="Get a server" />
      {data.allowances.length > 0 && <Mine items={data.allowances} reload={reload} onCreated={onCreated} />}

      <Card title="Order a server" icon={MdAddShoppingCart} premium hint="We confirm your order and tell you how to pay. Your server can be created once it is confirmed.">
        {!data.canOrder && <Notice kind="warn">Connect an email to your account before ordering. In the ServerKit app, open your server, then Web account.</Notice>}
        {data.plans.length === 0 && <Empty icon={MdDns} title="Nothing to order right now">Contact support if you need a server.</Empty>}
        {act.error && <Notice kind="error">{act.error}</Notice>}
        <ul className="grid gap-3 sm:grid-cols-2">
          {data.plans.map((p) => (
            <li key={p.planId} className="rounded-xl border border-line bg-white/[0.045] p-4">
              <p className="font-bold">{p.name}</p>
              <p className="mt-1 text-lg font-bold text-gold">{p.price}</p>
              <p className="mt-1 text-sm text-muted">{p.cpuCores} CPU · {p.memoryMb} MB memory · {p.diskGb} GB disk</p>
              {chosen === p.planId ? (
                <div className="mt-3">
                  <Field label="Anything we should know? (optional)"><input className="input" value={message} maxLength={300} onChange={(e) => setMessage(e.target.value)} placeholder="How you would like to pay, phone number…" /></Field>
                  <span className="flex gap-2">
                    <Button disabled={act.busy} onClick={() => order(p.planId)}>Send order</Button>
                    <Button variant="ghost" onClick={() => setChosen('')}>Cancel</Button>
                  </span>
                </div>
              ) : <Button className="mt-3" disabled={!data.canOrder} onClick={() => { setChosen(p.planId); act.clear() }}>Order</Button>}
            </li>
          ))}
        </ul>
      </Card>

      {data.orders.length > 0 && (
        <Card title="Your orders" icon={MdReceiptLong}>
          <ul className="space-y-2">
            {data.orders.map((o) => (
              <li key={o.orderId} className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-white/[0.045] p-3">
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold">{planName(o.planId)} · {o.price}</span>
                  <span className="block text-xs text-muted">{ORDER[o.status]} · {fmtDate(o.createdAt)}{o.reason ? ` · ${o.reason}` : ''}</span>
                </span>
                {o.status === 'pending' && <Button variant="ghost" disabled={act.busy} onClick={() => act.run(async () => { await api.cancelOrder(o.orderId); await reload() })}>Cancel order</Button>}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  )
}
