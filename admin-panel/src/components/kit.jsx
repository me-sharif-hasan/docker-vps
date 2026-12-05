import { useState } from 'react'
import { MdInfoOutline } from 'react-icons/md'
import Card from './card/Card'
import { btnIcon } from './btnIcon'

export const inputCls = 'w-full rounded-xl border border-gray-200 bg-white p-2.5 text-sm text-navy-700 outline-none transition focus:border-brand-500 focus:ring-2 focus:ring-brand-500/20 dark:border-white/10 dark:bg-black/25 dark:text-white'

// Written out in full so the stylesheet build can see each class.
const KINDS = { primary: 'btn-primary', ghost: 'btn-ghost', danger: 'btn-danger' }

// Icon + short text. The icon is picked from the label (see btnIcon.js);
// pass icon={SomeIcon} to override or icon={false} for text only.
export function Btn({ children, kind = 'primary', className = '', icon, ...rest }) {
  const Icon = icon === false ? null : (icon || btnIcon(children))
  return (
    <button {...rest} className={`btn ${KINDS[kind]} ${className}`}>
      {Icon && <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />}{children}
    </button>
  )
}

// (i) button that shows a tooltip on hover or keyboard focus. Use it for
// explanations instead of a paragraph under the heading.
export function Info({ children, className = '' }) {
  return (
    <span className={`group relative inline-flex align-middle ${className}`}>
      <button type="button" aria-label="More info" className="rounded-full text-gray-400 outline-none hover:text-brand-500 focus-visible:text-brand-500">
        <MdInfoOutline className="h-4 w-4" aria-hidden="true" />
      </button>
      <span role="tooltip" className="pointer-events-none absolute left-0 top-full z-20 mt-1 w-64 max-w-[80vw] rounded-lg bg-gray-900 p-2 text-xs font-normal normal-case text-white opacity-0 shadow-lg transition group-hover:opacity-100 group-focus-within:opacity-100">
        {children}
      </span>
    </span>
  )
}

// hint = explanation, shown as an (i) tooltip next to the title.
// note = a live fact the operator must see (status, counts); stays visible.
export function Panel({ title, hint, note, actions, children, extra = '' }) {
  return (
    <Card extra={`p-5 ${extra}`}>
      <div className="mb-3 flex items-center gap-2">
        <h4 className="text-lg font-bold text-navy-700 dark:text-white">{title}</h4>
        {hint && <Info>{hint}</Info>}
        <div className="ml-auto flex gap-2">{actions}</div>
      </div>
      {note && <p className="mb-3 text-sm text-gray-500 dark:text-gray-400">{note}</p>}
      {/* A plain block, so a button is only as wide as its label. */}
      <div>{children}</div>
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
