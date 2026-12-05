import { useEffect, useState, useSyncExternalStore } from 'react'
import { MdContentCopy, MdCheck } from 'react-icons/md'
import { api } from '../api/client'

// A device id wherever the admin sees one: country flag, the full id, copy.

// One shared, throttled fetch however many ids are on screen.
const REFRESH_MS = 30_000
let countries = {}
let fetchedAt = 0
let loading = false
const listeners = new Set()
const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn) }

async function load() {
  if (loading || Date.now() - fetchedAt < REFRESH_MS) return
  loading = true
  try {
    countries = await api.getDeviceCountries()
    listeners.forEach((fn) => fn())
  } catch { /* the id is still shown without a flag */ } finally {
    fetchedAt = Date.now()
    loading = false
  }
}

// Drawn as SVG because Windows has no flag emoji. Loaded only when needed.
let flagsPromise = null
let regionNames = null
try { regionNames = new Intl.DisplayNames(['en'], { type: 'region' }) } catch { /* code only */ }

export function Country({ code }) {
  const [Flag, setFlag] = useState(null)
  useEffect(() => {
    let live = true
    if (!code) return undefined
    flagsPromise ||= import('country-flag-icons/react/3x2')
    flagsPromise.then((all) => { if (live) setFlag(() => all[code] || null) }).catch(() => {})
    return () => { live = false }
  }, [code])
  if (!code) return <span className="text-gray-400" title="No country recorded">-</span>
  let name = code
  try { name = regionNames?.of(code) || code } catch { /* unknown code */ }
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs" title={name}>
      {Flag && <Flag className="h-3 w-[18px] rounded-sm" />}
      {code}
    </span>
  )
}

export function CopyButton({ text }) {
  const [done, setDone] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setDone(true)
      setTimeout(() => setDone(false), 1500)
    } catch { window.getSelection()?.removeAllRanges() }
  }
  return (
    <button type="button" onClick={copy} title="Copy" aria-label="Copy" className="text-gray-400 hover:text-brand-500">
      {done ? <MdCheck className="h-4 w-4 text-green-500" /> : <MdContentCopy className="h-4 w-4" />}
    </button>
  )
}

export default function Device({ id, country }) {
  const known = useSyncExternalStore(subscribe, () => countries)
  useEffect(() => {
    load()
    const timer = setInterval(load, REFRESH_MS)
    return () => clearInterval(timer)
  }, [])
  if (!id) return <span>-</span>
  return (
    <span className="inline-flex items-center gap-2">
      <Country code={country !== undefined ? country : known[id]?.country} />
      <span className="break-all font-mono text-xs">{id}</span>
      <CopyButton text={id} />
    </span>
  )
}
