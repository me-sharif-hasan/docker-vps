import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { MdFullscreen, MdFullscreenExit, MdPlayArrow, MdPowerSettingsNew, MdTextDecrease, MdTextIncrease } from 'react-icons/md'
import { consoleApi, inputQueue, readConsole } from '../../api/console'
import { Button, Notice } from '../ui'
import { serverName } from '../../format'

const THEME = {
  background: '#00000000', foreground: '#e9eef6', cursor: '#f2c15b', cursorAccent: '#090c12', selectionBackground: '#f2c15b55',
  black: '#1b2231', red: '#f87171', green: '#34d399', yellow: '#fbbf24', blue: '#60a5fa', magenta: '#c084fc', cyan: '#55dff5', white: '#d7deea',
  brightBlack: '#6d7a92', brightRed: '#fca5a5', brightGreen: '#6ee7b7', brightYellow: '#ffdc8f', brightBlue: '#93c5fd', brightMagenta: '#d8b4fe', brightCyan: '#a5f3fc', brightWhite: '#ffffff'
}

// Keys a phone keyboard does not have.
const KEYS = [['Esc', '\x1b'], ['Tab', '\t'], ['Ctrl+C', '\x03'], ['Ctrl+D', '\x04'], ['Ctrl+Z', '\x1a'], ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C']]

const STATES = { idle: ['bg-faint', 'Not connected'], connecting: ['bg-amber animate-pulse', 'Connecting'], open: ['bg-mint', 'Connected'], closed: ['bg-rose', 'Closed'] }

export default function ConsoleTab ({ s }) {
  const host = useRef(null)
  const term = useRef(null)
  const fit = useRef(null)
  const live = useRef(null) // { id, send, abort }
  const attempt = useRef(0)
  const [state, setState] = useState('idle')
  const [reason, setReason] = useState('')
  const [full, setFull] = useState(false)
  const [fontSize, setFontSize] = useState(14)
  const running = s.status === 'running'

  const disconnect = useCallback((tellServer = true) => {
    attempt.current++
    const current = live.current
    live.current = null
    if (!current) return
    current.abort.abort()
    if (tellServer) consoleApi.close(current.id).catch(() => {})
  }, [])

  useEffect(() => {
    const t = new Terminal({
      theme: THEME, fontSize: 14, cursorBlink: true, scrollback: 5000, allowTransparency: true,
      fontFamily: '"JetBrains Mono", "Cascadia Mono", Consolas, ui-monospace, monospace'
    })
    const f = new FitAddon()
    t.loadAddon(f)
    t.open(host.current)
    f.fit()
    term.current = t; fit.current = f
    t.onData((data) => live.current?.send(data))
    let timer
    t.onResize(({ cols, rows }) => {
      clearTimeout(timer)
      timer = setTimeout(() => live.current && consoleApi.resize(live.current.id, cols, rows).catch(() => {}), 200)
    })
    const watch = new ResizeObserver(() => { try { f.fit() } catch { /* hidden */ } })
    watch.observe(host.current)
    return () => { clearTimeout(timer); watch.disconnect(); disconnect(); t.dispose() }
  }, [disconnect])

  useEffect(() => { term.current.options.fontSize = fontSize; fit.current.fit() }, [fontSize])

  const connect = useCallback(async () => {
    disconnect()
    const mine = ++attempt.current
    const t = term.current
    t.reset(); fit.current.fit()
    setState('connecting'); setReason('')
    const finish = (why) => {
      if (mine !== attempt.current) return
      live.current = null
      setState('closed'); setReason(why)
    }
    try {
      const { consoleId } = await consoleApi.open(s.uuid, t.cols, t.rows)
      if (mine !== attempt.current) { consoleApi.close(consoleId).catch(() => {}); return }
      const abort = new AbortController()
      live.current = { id: consoleId, abort, send: inputQueue(consoleId, (e) => finish(e.message)) }
      setState('open'); t.focus()
      await readConsole(consoleId, { signal: abort.signal, onOutput: (data) => t.write(data), onEnd: finish })
    } catch (e) {
      finish(e.name === 'AbortError' ? '' : e.message)
    }
  }, [s.uuid, disconnect])

  // Opening the tab is the request for a console: connect straight away.
  useEffect(() => { if (running) connect() }, [running, connect])

  const end = () => { disconnect(); setState('closed'); setReason('Closed.') }
  const type = (data) => { live.current?.send(data); term.current.focus() }
  const [dot, label] = STATES[state]
  const busy = state === 'open' || state === 'connecting'

  return (
    <div className={full ? 'fixed inset-0 z-50 flex flex-col bg-ink/95 p-2 sm:p-4' : ''}>
      {!running && <Notice kind="warn">Start the server to open a console.</Notice>}
      <section className={`overflow-hidden rounded-2xl border border-edge bg-black/55 shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_30px_60px_-30px_rgba(0,0,0,0.9)] backdrop-blur-xl ${full ? 'flex min-h-0 flex-1 flex-col' : ''}`}>
        <div className="glass-bar flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
          <span className={`h-2 w-2 rounded-full ${dot}`} />
          <span className="text-xs font-semibold" role="status">{label}</span>
          <span className="truncate font-mono text-xs text-faint">labuser · {serverName(s)}</span>
          <span className="ml-auto flex items-center gap-2">
            <Button variant="ghost" icon={MdTextDecrease} aria-label="Smaller text" className="!min-h-[2.25rem] !px-2.5" onClick={() => setFontSize((v) => Math.max(10, v - 1))} />
            <Button variant="ghost" icon={MdTextIncrease} aria-label="Larger text" className="!min-h-[2.25rem] !px-2.5" onClick={() => setFontSize((v) => Math.min(22, v + 1))} />
            <Button variant="ghost" icon={full ? MdFullscreenExit : MdFullscreen} aria-label={full ? 'Leave full screen' : 'Full screen'} className="!min-h-[2.25rem] !px-2.5" onClick={() => setFull((v) => !v)} />
            {busy
              ? <Button variant="danger" icon={MdPowerSettingsNew} className="!min-h-[2.25rem] !px-4 !text-xs" onClick={end}>Disconnect</Button>
              : <Button icon={MdPlayArrow} className="!min-h-[2.25rem] !px-4 !text-xs" disabled={!running} onClick={connect}>Connect</Button>}
          </span>
        </div>
        {reason && <p className="border-b border-line bg-amber/10 px-3 py-2 text-xs" role="alert">{reason}</p>}
        <div className={`p-2 ${full ? 'min-h-0 flex-1' : 'h-[60vh] min-h-[320px]'}`}>
          <div ref={host} className="h-full w-full" />
        </div>
        <div className="no-scrollbar flex gap-1.5 overflow-x-auto border-t border-line px-3 py-2">
          {KEYS.map(([name, data]) => (
            <button key={name} type="button" disabled={state !== 'open'} onClick={() => type(data)}
              className="shrink-0 rounded-md border border-edge bg-white/[0.07] px-2.5 py-1 font-mono text-xs disabled:opacity-40">{name}</button>
          ))}
        </div>
      </section>
      {!full && <p className="mt-3 text-xs text-muted">No SSH key needed: the console signs in with your server's own key, which never leaves our side. What you type is not recorded. It closes after 20 minutes without typing.</p>}
    </div>
  )
}
