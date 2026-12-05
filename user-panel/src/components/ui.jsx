import React, { useState } from 'react'
import { MdCheck, MdContentCopy, MdInfoOutline } from 'react-icons/md'
import { statusTone } from '../format'
import { btnIcon } from './btnIcon'

const TONES = {
  good: 'border-mint/30 bg-mint/10 text-mint',
  warn: 'border-amber/30 bg-amber/10 text-amber',
  bad: 'border-rose/30 bg-rose/10 text-rose'
}
const DOTS = { good: 'bg-mint', warn: 'bg-amber', bad: 'bg-rose' }

export function Badge ({ status, children }) {
  const tone = statusTone(status)
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium capitalize ${TONES[tone]}`}>
      <span className="relative flex h-1.5 w-1.5">
        {status === 'running' && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-mint opacity-70" />}
        <span className={`relative inline-flex h-1.5 w-1.5 rounded-full ${DOTS[tone]}`} />
      </span>
      {children || status}
    </span>
  )
}

export const buttonClass = (variant = 'primary') => `inline-flex min-h-[2.5rem] items-center justify-center gap-2 rounded-xl px-5 py-2 text-sm font-semibold transition enabled:hover:-translate-y-px sm:whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-40 ${{
  primary: 'bg-gradient-to-b from-goldlight to-gold text-ink enabled:hover:shadow-glow',
  danger: 'border border-rose/40 bg-rose/10 text-rose enabled:hover:bg-rose/20',
  ghost: 'border border-edge bg-white/[0.07] text-text shadow-[inset_0_1px_0_rgba(255,255,255,0.14)] backdrop-blur enabled:hover:bg-white/[0.13]'
}[variant]}`

// Icon + short text. The icon is picked from the label (see btnIcon.js);
// pass icon={SomeIcon} to override or icon={false} for text only.
export function Button ({ children, variant = 'primary', className = '', icon, ...rest }) {
  const Icon = icon === false ? null : (icon || btnIcon(children))
  return (
    <button {...rest} className={`${buttonClass(variant)} ${className}`}>
      {Icon && <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />}{children}
    </button>
  )
}

// (i) button that shows a tooltip on hover or keyboard focus. Use it for
// explanations instead of a paragraph.
export function Info ({ children, className = '' }) {
  return (
    <span className={`group relative inline-flex align-middle ${className}`}>
      <button type="button" aria-label="More info" className="rounded-full text-faint hover:text-gold focus-visible:text-gold">
        <MdInfoOutline className="h-4 w-4" aria-hidden="true" />
      </button>
      <span role="tooltip" className="pointer-events-none absolute left-0 top-full z-30 mt-2 hidden w-64 group-focus-within:block group-hover:block max-sm:fixed max-sm:inset-x-4 max-sm:bottom-4 max-sm:top-auto max-sm:w-auto glass-pop p-3 text-xs font-normal normal-case leading-relaxed tracking-normal text-text ">
        {children}
      </span>
    </span>
  )
}

// hint shows as an (i) tooltip beside the label, not as a paragraph.
export function Field ({ label, children, hint }) {
  return (
    <label className="mb-4 block text-sm text-muted">
      <span className="mb-1.5 flex items-center gap-1.5">{label}{hint && <Info>{hint}</Info>}</span>
      {children}
    </label>
  )
}

export const inputClass = 'input'

export function Notice ({ kind = 'info', children }) {
  const styles = {
    info: 'border-sky/30 bg-sky/10',
    warn: 'border-amber/30 bg-amber/10',
    error: 'border-rose/40 bg-rose/10',
    good: 'border-mint/30 bg-mint/10'
  }[kind]
  return <div role={kind === 'error' ? 'alert' : 'note'} className={`mb-3 rounded-xl border px-4 py-3 text-sm text-text ${styles}`}>{children}</div>
}

export function Row ({ label, children }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-line py-2.5 text-sm last:border-0">
      <span className="text-muted">{label}</span>
      <span className="break-all text-right font-medium text-text">{children}</span>
    </div>
  )
}

export async function copyText (value) {
  try { await navigator.clipboard.writeText(value); return true } catch { return false }
}

export function CopyButton ({ value, label = 'Copy', className = '' }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    if (await copyText(value)) { setCopied(true); setTimeout(() => setCopied(false), 1500) }
  }
  const Icon = copied ? MdCheck : MdContentCopy
  return (
    <button type="button" onClick={copy} className={`inline-flex items-center gap-1 rounded-md border border-line bg-white/[0.08] px-2 py-1 text-xs font-medium text-muted hover:border-edge hover:text-text ${className}`}>
      <Icon className={`h-3.5 w-3.5 ${copied ? 'text-mint' : ''}`} aria-hidden="true" />{copied ? 'Copied' : label}
    </button>
  )
}

export function CodeBlock ({ children, prompt }) {
  return (
    <div className="flex items-start gap-3 rounded-xl border border-line bg-black/30 p-3">
      <pre className="min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs leading-6 text-text">
        {prompt && <span className="select-none text-gold">$ </span>}{children}
      </pre>
      <CopyButton value={children} />
    </div>
  )
}

export function PageHeader ({ eyebrow, title, children }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div>
        {eyebrow && <p className="eyebrow">{eyebrow}</p>}
        <h1 className="mt-1 text-2xl font-bold tracking-tight sm:text-3xl">{title}</h1>
      </div>
      {children && <div className="flex flex-wrap gap-2">{children}</div>}
    </div>
  )
}

export function Empty ({ icon: Icon, title, children }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-line px-4 py-8 text-center">
      {Icon && <Icon className="h-7 w-7 text-faint" aria-hidden="true" />}
      <p className="text-sm font-semibold">{title}</p>
      {children && <div className="max-w-sm text-sm text-muted">{children}</div>}
    </div>
  )
}

export function Loading () {
  return (
    <div className="space-y-4" role="status" aria-label="Loading">
      <div className="h-32 animate-pulse rounded-2xl border border-line bg-panel" />
      <div className="h-56 animate-pulse rounded-2xl border border-line bg-panel" />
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
      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-[12rem] flex-1 text-sm text-muted">
          <span className="mb-1.5 flex items-center gap-1.5">Type <b className="font-mono text-text">{word}</b> to confirm{description && <Info>{description}</Info>}</span>
          <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" className="input" />
        </label>
        <Button variant={variant} disabled={typed !== word || busy} onClick={go}>{busy ? busyLabel : label}</Button>
      </div>
      {error && <p className="mt-2 text-sm text-rose" role="alert">{error}</p>}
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
