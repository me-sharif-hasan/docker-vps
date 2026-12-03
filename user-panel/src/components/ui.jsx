import React, { useState } from 'react'
import { MdInfoOutline } from 'react-icons/md'
import { statusClass } from '../format'
import { btnIcon } from './btnIcon'

export function Badge ({ status, children }) {
  return <span className={`text-xs px-2 py-1 rounded-full ${statusClass(status)}`}>{children || status}</span>
}

// Icon + short text. The icon is picked from the label (see btnIcon.js);
// pass icon={SomeIcon} to override or icon={false} for text only.
export function Button ({ children, variant = 'primary', className = '', icon, ...rest }) {
  const styles = {
    primary: 'bg-brand-500 text-white',
    danger: 'bg-red-600 text-white',
    ghost: 'bg-gray-100 text-navy-700'
  }[variant]
  const Icon = icon === false ? null : (icon || btnIcon(children))
  return (
    <button {...rest} className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-40 ${styles} ${className}`}>
      {Icon && <Icon className="h-4 w-4" aria-hidden="true" />}{children}
    </button>
  )
}

// (i) button that shows a tooltip on hover or keyboard focus. Use it for
// explanations instead of a paragraph.
export function Info ({ children, className = '' }) {
  return (
    <span className={`group relative inline-flex align-middle ${className}`}>
      <button type="button" aria-label="More info" className="rounded-full text-gray-500 outline-none hover:text-brand-500 focus-visible:text-brand-500">
        <MdInfoOutline className="h-4 w-4" aria-hidden="true" />
      </button>
      <span role="tooltip" className="pointer-events-none absolute left-0 top-full z-20 mt-1 w-64 max-w-[80vw] rounded-lg bg-gray-900 p-2 text-xs font-normal text-white opacity-0 shadow-lg transition group-hover:opacity-100 group-focus-within:opacity-100">
        {children}
      </span>
    </span>
  )
}

// hint shows as an (i) tooltip beside the label, not as a paragraph.
export function Field ({ label, children, hint }) {
  return (
    <label className="block text-sm text-gray-700 mb-3">
      <span className="mb-1 flex items-center gap-1.5">{label}{hint && <Info>{hint}</Info>}</span>
      {children}
    </label>
  )
}

export const inputClass = 'w-full border border-gray-300 rounded-lg px-3 py-2 text-sm'

export function Notice ({ kind = 'info', children }) {
  const styles = { info: 'bg-blue-50 text-blue-700', warn: 'bg-amber-50 text-amber-700', error: 'bg-red-50 text-red-700' }[kind]
  return <div role={kind === 'error' ? 'alert' : 'note'} className={`rounded-lg px-3 py-2 text-sm mb-3 ${styles}`}>{children}</div>
}

export function Row ({ label, children }) {
  return (
    <div className="flex justify-between gap-4 py-2 border-b border-gray-100 last:border-0 text-sm">
      <span className="text-gray-700">{label}</span>
      <span className="text-navy-700 font-medium text-right break-all">{children}</span>
    </div>
  )
}

export function CodeBlock ({ children }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try { await navigator.clipboard.writeText(children); setCopied(true); setTimeout(() => setCopied(false), 1500) } catch { /* clipboard blocked */ }
  }
  return (
    <div className="relative">
      <pre className="bg-gray-100 rounded-lg p-3 pr-16 text-xs overflow-x-auto whitespace-pre-wrap break-all">{children}</pre>
      <button onClick={copy} className="absolute top-2 right-2 text-xs bg-white rounded px-2 py-1 border border-gray-300">{copied ? 'Copied' : 'Copy'}</button>
    </div>
  )
}

// A destructive action that needs the user to type a word first.
export function ConfirmAction ({ word, label, description, busyLabel = 'Working…', onConfirm, variant = 'danger' }) {
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const go = async () => {
    setBusy(true); setError('')
    try { await onConfirm(typed); setTyped('') } catch (e) { setError(e.message) } finally { setBusy(false) }
  }
  return (
    <div>
      <div className="flex gap-2 items-end">
        <label className="flex-1 text-sm text-gray-700">
          <span className="mb-1 flex items-center gap-1.5">Type {word} to confirm{description && <Info>{description}</Info>}</span>
          <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" className={inputClass} />
        </label>
        <Button variant={variant} disabled={typed !== word || busy} onClick={go}>{busy ? busyLabel : label}</Button>
      </div>
      {error && <p className="text-red-600 text-sm mt-2" role="alert">{error}</p>}
    </div>
  )
}

// Runs an async action and shows its error in place.
export function useAction () {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const run = async (fn) => {
    setBusy(true); setError('')
    try { return await fn() } catch (e) { setError(e.message); return undefined } finally { setBusy(false) }
  }
  return { busy, error, run, clear: () => setError('') }
}
