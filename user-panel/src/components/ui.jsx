import React, { useState } from 'react'
import { statusClass } from '../format'

export function Badge ({ status, children }) {
  return <span className={`text-xs px-2 py-1 rounded-full ${statusClass(status)}`}>{children || status}</span>
}

export function Button ({ children, variant = 'primary', className = '', ...rest }) {
  const styles = {
    primary: 'bg-brand-500 text-white',
    danger: 'bg-red-600 text-white',
    ghost: 'bg-gray-100 text-navy-700'
  }[variant]
  return (
    <button {...rest} className={`rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-40 ${styles} ${className}`}>
      {children}
    </button>
  )
}

export function Field ({ label, children, hint }) {
  return (
    <label className="block text-sm text-gray-700 mb-3">
      <span className="block mb-1">{label}</span>
      {children}
      {hint && <span className="block text-xs text-gray-600 mt-1">{hint}</span>}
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
      {description && <p className="text-gray-700 text-sm mb-2">{description}</p>}
      <div className="flex gap-2 items-end">
        <label className="flex-1 text-sm text-gray-700">
          <span className="block mb-1">Type {word} to confirm</span>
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
