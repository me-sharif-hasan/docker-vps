import { useEffect, useState } from 'react'
import { api } from '../api/client'
import { inputCls } from './kit'

const label = (t) => t.email || t.server || t.deviceId
const detail = (t) => [t.email && t.server, t.state, t.plan, `device ${t.deviceId.slice(0, 12)}`].filter(Boolean).join(' · ')

/* Search by email, server name or device ID, then pick one. */
export default function UserPicker({ value, onChange, className = '' }) {
  const [all, setAll] = useState([])
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [error, setError] = useState(null)
  useEffect(() => { api.noticeTargets().then((d) => setAll(d.targets)).catch((e) => setError(e.message)) }, [])

  const chosen = all.find((t) => t.deviceId === value)
  const q = query.trim().toLowerCase()
  const found = all.filter((t) => !q || [t.email, t.server, t.deviceId].some((v) => v && v.toLowerCase().includes(q)))
  const pick = (t) => { onChange(t.deviceId); setQuery(''); setOpen(false) }

  return (
    <div className={`relative ${className}`}>
      <input
        className={inputCls}
        role="combobox"
        aria-expanded={open}
        aria-label="User"
        placeholder="search by email, server name or device ID"
        value={open || !chosen ? query : [chosen.email, chosen.server].filter(Boolean).join(' · ') || chosen.deviceId}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onChange={(e) => { setQuery(e.target.value); setOpen(true); onChange('') }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setOpen(false)
          if (e.key === 'Enter' && open && found.length) { e.preventDefault(); pick(found[0]) }
        }}
      />
      {open && (
        <ul role="listbox" className="absolute z-20 mt-1 max-h-64 w-full overflow-auto rounded-xl border border-gray-200 bg-white p-1 shadow-xl dark:border-white/10 dark:bg-navy-800">
          {found.slice(0, 50).map((t) => (
            <li key={t.deviceId} role="option" aria-selected={t.deviceId === value}>
              {/* mousedown, so the pick lands before the input loses focus */}
              <button type="button" className="w-full rounded-lg px-3 py-2 text-left hover:bg-lightPrimary dark:hover:bg-white/10" onMouseDown={(e) => { e.preventDefault(); pick(t) }}>
                <span className="block break-all text-sm font-medium text-navy-700 dark:text-white">{label(t)}</span>
                <span className="block break-all text-xs text-gray-500">{detail(t)}</span>
              </button>
            </li>
          ))}
          {!found.length && <li className="px-3 py-2 text-sm text-gray-500">{error || 'No user matches.'}</li>}
          {found.length > 50 && <li className="px-3 py-2 text-xs text-gray-500">Showing 50 of {found.length}. Type to narrow.</li>}
        </ul>
      )}
    </div>
  )
}
