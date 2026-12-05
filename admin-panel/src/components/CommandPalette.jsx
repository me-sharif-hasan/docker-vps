import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { MdPersonSearch } from 'react-icons/md'
import routes from '../routes'

// Ctrl+K: jump to a page, or look a customer up from anywhere.
export default function CommandPalette({ onClose }) {
  const navigate = useNavigate()
  const [q, setQ] = useState('')
  const [at, setAt] = useState(0)
  const needle = q.trim().toLowerCase()
  const items = routes
    .filter((r) => !needle || `${r.group} ${r.name}`.toLowerCase().includes(needle))
    .map((r) => ({ id: r.path, name: r.name, group: r.group, icon: r.icon, to: r.path }))
  if (needle) items.push({ id: 'find', name: `Find user "${q.trim()}"`, group: 'Search', icon: MdPersonSearch, to: `/users?q=${encodeURIComponent(q.trim())}` })

  useEffect(() => setAt(0), [q])
  const pick = (item) => { if (!item) return; onClose(); navigate(item.to) }
  const keys = (e) => {
    if (e.key === 'Escape') onClose()
    if (e.key === 'ArrowDown') { e.preventDefault(); setAt((i) => Math.min(items.length - 1, i + 1)) }
    if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(0, i - 1)) }
    if (e.key === 'Enter') pick(items[at])
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center bg-black/60 p-4 pt-[12vh]" onClick={onClose}>
      <div role="dialog" aria-label="Search" className="glass relative w-full max-w-lg overflow-hidden rounded-2xl border shadow-3xl dark:!bg-navy-800/90" onClick={(e) => e.stopPropagation()}>
        <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={keys} placeholder="Go to a page, or type an email or id" aria-label="Search" className="w-full border-b border-gray-200 bg-transparent p-4 text-sm text-navy-900 outline-none dark:border-white/10 dark:text-white" />
        <ul className="max-h-80 overflow-y-auto p-2">
          {items.map((item, i) => {
            const Icon = item.icon
            return (
              <li key={item.id}>
                <button type="button" onMouseEnter={() => setAt(i)} onClick={() => pick(item)} className={`nav-item w-full ${i === at ? 'active' : ''}`}>
                  <Icon className="h-[18px] w-[18px]" aria-hidden="true" />
                  <span>{item.name}</span>
                  <span className="ml-auto text-xs text-gray-500">{item.group}</span>
                </button>
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}
