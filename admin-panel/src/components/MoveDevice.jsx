import { useState } from 'react'
import Card from './card/Card'
import ConfirmButton from './ConfirmButton'
import { api } from '../api/client'

const input = 'min-w-[280px] flex-1 rounded-xl border border-gray-200 bg-white/0 p-2.5 font-mono text-sm text-navy-700 outline-none focus:border-brand-500 dark:border-white/10 dark:text-white'

export default function MoveDevice({ from, setFrom, onMoved }) {
  const [to, setTo] = useState('')
  const [result, setResult] = useState(null)

  const move = async () => {
    setResult(null)
    try {
      const { moved } = await api.moveDevice(from.trim(), to.trim())
      setResult({ ok: true, text: `Moved: ${moved.join(', ')}.` })
      setFrom('')
      setTo('')
      onMoved?.()
    } catch (err) {
      setResult({ ok: false, text: err.message })
    }
  }

  return (
    <Card extra="p-5">
      <h4 className="mb-1 text-lg font-bold text-navy-700 dark:text-white">Move to a new device</h4>
      <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
        Reinstalling the app gives a phone a new device id. This moves the old id&apos;s comp entries, running grants,
        purchase record, saved server and panel account to the new one. Owner only. Real Play subscribers do not
        need it: restoring the purchase moves them by itself.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <input className={input} placeholder="old device id" value={from} onChange={(e) => setFrom(e.target.value)} />
        <input className={input} placeholder="new device id" value={to} onChange={(e) => setTo(e.target.value)} />
        {from.trim() && to.trim() && <ConfirmButton label="Move" confirmLabel="Really move?" onConfirm={move} />}
      </div>
      {result && <p className={`mt-3 text-sm font-medium ${result.ok ? 'text-green-600' : 'text-red-500'}`}>{result.text}</p>}
    </Card>
  )
}
