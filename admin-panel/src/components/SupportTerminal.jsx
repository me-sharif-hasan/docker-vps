import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { api, authHeaders } from '../api/client'
import { Btn } from './kit'

// A terminal on a customer's server, opened only while their ticket allows it.
export default function SupportTerminal({ ticketId, onClose }) {
  const host = useRef(null)
  const [note, setNote] = useState('Connecting...')

  useEffect(() => {
    const term = new Terminal({ fontSize: 13, cursorBlink: true, scrollback: 5000, theme: { background: '#0b1020' } })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host.current)
    fit.fit()
    const abort = new AbortController()
    let id = null
    let waiting = ''
    let sending = false
    let gone = false

    const finish = (why) => { if (!gone) { id = null; setNote(why) } }

    // One request at a time keeps keystrokes in order.
    const flush = async () => {
      if (sending) return
      sending = true
      while (waiting && id) {
        let size = Math.min(waiting.length, 8000)
        if (size < waiting.length && /[\uD800-\uDBFF]/.test(waiting[size - 1])) size--
        const chunk = waiting.slice(0, size)
        waiting = waiting.slice(size)
        try { await api.consoleInput(id, chunk) } catch (e) { waiting = ''; finish(e.message) }
      }
      sending = false
    }
    term.onData((data) => { if (id) { waiting += data; flush() } })
    term.onResize(({ cols, rows }) => { if (id) api.consoleResize(id, cols, rows).catch(() => {}) })
    const watch = new ResizeObserver(() => fit.fit())
    watch.observe(host.current)

    const connect = async () => {
      const opened = await api.openSupportConsole(ticketId, term.cols, term.rows)
      if (gone) return api.consoleClose(opened.consoleId).catch(() => {})
      id = opened.consoleId
      setNote('')
      term.focus()
      const res = await fetch(`/api/admin/console/${id}/stream`, { headers: authHeaders(), signal: abort.signal })
      if (!res.ok || !res.body) throw new Error('The console could not be reached.')
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let pending = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return finish('The connection was lost.')
        pending += decoder.decode(value, { stream: true })
        const events = pending.split('\n\n')
        pending = events.pop()
        for (const event of events) {
          if (!event.startsWith('data: ')) continue
          const message = JSON.parse(event.slice(6))
          if (message.o) term.write(Uint8Array.from(atob(message.o), (c) => c.charCodeAt(0)))
          if (message.end) return finish(message.end)
        }
      }
    }
    // Waiting a tick means a screen that is torn down at once never connects.
    const start = setTimeout(() => connect().catch((e) => finish(e.message)), 0)

    return () => {
      gone = true
      clearTimeout(start)
      abort.abort()
      if (id) api.consoleClose(id).catch(() => {})
      watch.disconnect()
      term.dispose()
    }
  }, [ticketId])

  return (
    <div className="overflow-hidden rounded-xl bg-[#0b1020] p-2">
      <div className="mb-2 flex items-center gap-2 text-xs text-gray-300">
        <span role="status">{note || 'Connected to the customer server as labuser. The customer was told.'}</span>
        <Btn kind="ghost" className="ml-auto" onClick={onClose}>Close terminal</Btn>
      </div>
      <div ref={host} className="h-80" />
    </div>
  )
}
