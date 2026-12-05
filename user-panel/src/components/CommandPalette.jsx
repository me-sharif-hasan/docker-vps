import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { MdContentCopy, MdDns, MdLogout, MdSearch, MdTerminal } from 'react-icons/md'
import { copyText } from './ui'
import { serverName, sshCommand } from '../format'

// Ctrl+K: jump to any page or server, or copy a connection command.
export default function CommandPalette ({ open, onClose, pages, servers, onSignOut }) {
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const [at, setAt] = useState(0)
  const input = useRef(null)

  const commands = useMemo(() => [
    ...pages.map((p) => ({ id: p.to, name: p.label, group: 'Go to', icon: p.icon, run: () => navigate(p.to) })),
    ...servers.flatMap((s) => [
      { id: `open-${s.uuid}`, name: `Open ${serverName(s)}`, group: `${s.host}:${s.sshPort}`, icon: MdDns, run: () => navigate(`/servers/${s.uuid}`) },
      { id: `console-${s.uuid}`, name: `Open console on ${serverName(s)}`, group: 'Terminal', icon: MdTerminal, run: () => navigate(`/servers/${s.uuid}?tab=console`) },
      { id: `ssh-${s.uuid}`, name: `Copy SSH command for ${serverName(s)}`, group: 'Copy', icon: MdContentCopy, run: () => copyText(sshCommand(s)) }
    ]),
    { id: 'signout', name: 'Sign out', group: 'Account', icon: MdLogout, run: onSignOut }
  ], [pages, servers, navigate, onSignOut])

  const shown = commands.filter((c) => `${c.name} ${c.group}`.toLowerCase().includes(query.trim().toLowerCase()))

  useEffect(() => { if (open) { setQuery(''); setAt(0); input.current?.focus() } }, [open])

  if (!open) return null
  const pick = (c) => { if (!c) return; onClose(); c.run() }
  const keys = (e) => {
    if (e.key === 'Escape') onClose()
    else if (e.key === 'ArrowDown') { e.preventDefault(); setAt((i) => Math.min(shown.length - 1, i + 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(0, i - 1)) }
    else if (e.key === 'Enter') { e.preventDefault(); pick(shown[at]) }
    else if (e.key === 'Tab') e.preventDefault()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/70 p-4 pt-[12vh] backdrop-blur-sm" onMouseDown={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Command palette" className="glass-pop w-full max-w-lg animate-rise overflow-hidden" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-line px-4">
          <MdSearch className="h-5 w-5 text-faint" aria-hidden="true" />
          <input ref={input} value={query} onChange={(e) => { setQuery(e.target.value); setAt(0) }} onKeyDown={keys}
            placeholder="Search pages, servers and actions" aria-label="Search commands" className="w-full bg-transparent py-4 text-sm outline-none focus-visible:outline-none" />
          <kbd className="rounded border border-line px-1.5 text-[10px] text-faint">Esc</kbd>
        </div>
        <ul className="max-h-80 overflow-y-auto p-2" role="listbox">
          {shown.length === 0 && <li className="px-3 py-6 text-center text-sm text-muted">Nothing matches.</li>}
          {shown.map((c, i) => (
            <li key={c.id} role="option" aria-selected={i === at}>
              <button type="button" onMouseEnter={() => setAt(i)} onClick={() => pick(c)}
                className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm ${i === at ? 'glass-active' : ''}`}>
                <c.icon className={`h-4 w-4 shrink-0 ${i === at ? 'text-gold' : 'text-faint'}`} aria-hidden="true" />
                <span className="flex-1 truncate">{c.name}</span>
                <span className="shrink-0 text-xs text-faint">{c.group}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}
