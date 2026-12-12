import { useState } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import ConfirmButton from '../../components/ConfirmButton'
import { Btn, Panel, Rows, Err, Ok, inputCls, useDo, when } from '../../components/kit'

// The address shown on the customer's "DNS records" screen for a root domain.
export default function CustomerIp() {
  const { data, error, refresh } = usePolling(api.ops, 20000)
  const act = useDo(refresh)
  const [ip, setIp] = useState('')
  const [days, setDays] = useState('30')
  const [notify, setNotify] = useState(true)
  const [msg, setMsg] = useState('')
  const info = data?.customerIp
  const change = (e) => {
    e.preventDefault()
    setMsg('')
    act.run(async () => {
      const moved = await api.setCustomerIp(ip.trim(), Number(days), notify)
      setIp('')
      setMsg(moved.until ? `Changed. ${moved.from} stays accepted until ${when(moved.until)}.` : 'Changed.')
    })
  }
  return (
    <Panel title="Customer A record address" note={`Customers are told to use: ${info?.current || 'not set'}`}
      hint="Root domains point an A record here. An old address is accepted until its grace date, so keep it forwarding traffic until then. Point the *.cname record of your sites domain at the same address.">
      <Err>{error || act.error}</Err><Ok>{msg}</Ok>
      <form className="mb-3 flex flex-wrap items-end gap-3" onSubmit={change}>
        <label className="text-sm text-gray-600 dark:text-gray-300"><span className="mb-1 block">New IPv4 address</span>
          <input className={inputCls} placeholder="203.0.113.5" value={ip} onChange={(e) => setIp(e.target.value)} /></label>
        <label className="text-sm text-gray-600 dark:text-gray-300"><span className="mb-1 block">Keep old address for (days)</span>
          <input className={inputCls} type="number" min="0" max="365" value={days} onChange={(e) => setDays(e.target.value)} /></label>
        <label className="flex items-center gap-2 pb-3 text-sm text-navy-700 dark:text-white">
          <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />Tell users with their own domain
        </label>
        <Btn disabled={act.busy || !ip.trim()}>Change address</Btn>
      </form>
      <Rows head={['Old address', 'Accepted until', '']} empty="No address is in a grace period."
        rows={(info?.previous || []).map((p) => [p.ip, when(p.until),
          <span key="a" className="flex gap-2">
            <Btn kind="ghost" onClick={() => act.run(() => api.setCustomerIpGrace(p.ip, Number(days) || 30))}>Set to {Number(days) || 30} days from now</Btn>
            <ConfirmButton label="End now" onConfirm={() => act.run(() => api.setCustomerIpGrace(p.ip, 0))} />
          </span>])} />
    </Panel>
  )
}
