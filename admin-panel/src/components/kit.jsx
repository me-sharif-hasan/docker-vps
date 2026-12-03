import { useState } from 'react'
import Card from './card/Card'

export const inputCls = 'w-full rounded-xl border border-gray-200 bg-white/0 p-2.5 text-sm text-navy-700 outline-none focus:border-brand-500 dark:border-white/10 dark:text-white'

export function Btn({ children, kind = 'primary', className = '', ...rest }) {
  const k = { primary: 'bg-brand-500 text-white hover:bg-brand-600', ghost: 'bg-lightPrimary text-navy-700 dark:bg-white/10 dark:text-white', danger: 'bg-red-50 text-red-600 hover:bg-red-100' }[kind]
  return <button {...rest} className={`rounded-lg px-3 py-1.5 text-xs font-bold transition disabled:opacity-50 ${k} ${className}`}>{children}</button>
}

export function Panel({ title, hint, actions, children, extra = '' }) {
  return (
    <Card extra={`p-5 ${extra}`}>
      <div className="mb-3 flex items-center gap-3">
        <h4 className="text-lg font-bold text-navy-700 dark:text-white">{title}</h4>
        <div className="ml-auto flex gap-2">{actions}</div>
      </div>
      {hint && <p className="mb-3 text-sm text-gray-500 dark:text-gray-400">{hint}</p>}
      {children}
    </Card>
  )
}

export const Err = ({ children }) => (children ? <p role="alert" className="mb-3 text-sm font-medium text-red-500">{children}</p> : null)
export const Ok = ({ children }) => (children ? <p className="mb-3 text-sm font-medium text-green-600">{children}</p> : null)
export const when = (ms) => (ms ? new Date(ms).toLocaleString() : '-')

// Run an async action; surfaces its error in-place.
export function useDo(after) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const run = async (fn) => {
    setBusy(true); setError('')
    try { const r = await fn(); if (after) await after(); return r } catch (e) { setError(e.message) } finally { setBusy(false) }
  }
  return { busy, error, run }
}

// Plain list rows: [{cells...}] without sorting machinery.
export function Rows({ head, rows, empty = 'Nothing here.' }) {
  if (!rows.length) return <p className="text-sm text-gray-500 dark:text-gray-400">{empty}</p>
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead><tr className="border-b border-gray-200 dark:border-white/10">{head.map((h) => <th key={h} className="px-2 py-2 text-left text-xs font-bold uppercase text-gray-500">{h}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i} className="border-b border-gray-100 align-top dark:border-white/5">{r.map((c, j) => <td key={j} className="px-2 py-2 text-navy-700 dark:text-white">{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  )
}

export const CodeLine = ({ children }) => <pre className="overflow-x-auto break-all whitespace-pre-wrap rounded-lg bg-lightPrimary p-3 text-xs text-navy-700 dark:bg-white/10 dark:text-white">{children}</pre>
