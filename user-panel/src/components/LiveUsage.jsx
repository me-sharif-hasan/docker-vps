import React, { useEffect, useRef, useState } from 'react'
import { MdShowChart } from 'react-icons/md'
import { api } from '../api/client'
import Card from './Card'
import { fmtBytes } from '../format'

const EVERY_MS = 5000
const KEEP = 60 // five minutes at one reading every 5 seconds

// Readings of a running server while this page is open and visible. Network
// counters are totals, so the rate is the difference between two readings.
export function useUsage (uuid, running) {
  const [samples, setSamples] = useState([])
  const [error, setError] = useState('')
  const last = useRef(null)

  useEffect(() => {
    setSamples([]); setError(''); last.current = null
    if (!running) return undefined
    let live = true
    let waiting = false
    const read = async () => {
      if (waiting || document.hidden) return
      waiting = true
      try {
        const u = await api.usage(uuid)
        if (!live || !u.running || u.at === last.current?.at) return
        const prev = last.current
        const seconds = prev ? (u.at - prev.at) / 1000 : 0
        const rate = (now, before) => (seconds > 0 ? Math.max(0, now - before) / seconds : 0)
        last.current = u
        setSamples((list) => [...list, { ...u, inRate: rate(u.netInBytes, prev?.netInBytes), outRate: rate(u.netOutBytes, prev?.netOutBytes) }].slice(-KEEP))
        setError('')
      } catch (e) {
        if (live) setError(e.message)
      } finally { waiting = false }
    }
    read()
    const id = setInterval(read, EVERY_MS)
    return () => { live = false; clearInterval(id) }
  }, [uuid, running])

  return { samples, latest: samples[samples.length - 1] || null, error }
}

const W = 300
const H = 72

// One shared y axis. Hover or use the arrow keys to read any moment.
function Chart ({ samples, series, max, format, label }) {
  const [at, setAt] = useState(null)
  const top = max || Math.max(1, ...samples.flatMap((s) => series.map((k) => s[k.key]))) * 1.15
  const x = (i) => (samples.length < 2 ? W : (i / (KEEP - 1)) * W + (W - ((samples.length - 1) / (KEEP - 1)) * W))
  const y = (v) => H - 2 - (Math.min(v, top) / top) * (H - 6)
  const point = at != null ? samples[at] : null

  const move = (e) => {
    const box = e.currentTarget.getBoundingClientRect()
    const px = ((e.clientX - box.left) / box.width) * W
    let best = 0
    samples.forEach((_, i) => { if (Math.abs(x(i) - px) < Math.abs(x(best) - px)) best = i })
    setAt(best)
  }
  const keys = (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    setAt((i) => Math.min(samples.length - 1, Math.max(0, (i ?? samples.length - 1) + (e.key === 'ArrowLeft' ? -1 : 1))))
  }

  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="h-[72px] w-full touch-none" role="img" tabIndex={0}
        aria-label={`${label}, last five minutes`} onPointerMove={move} onPointerLeave={() => setAt(null)} onKeyDown={keys} onBlur={() => setAt(null)}>
        {[0.5, 1].map((f) => <line key={f} x1="0" x2={W} y1={y(top * f * 0.98)} y2={y(top * f * 0.98)} stroke="#242e3f" strokeWidth="1" vectorEffect="non-scaling-stroke" />)}
        <line x1="0" x2={W} y1={H - 1} y2={H - 1} stroke="#33405a" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        {samples.length > 1 && series.map((k) => {
          const line = samples.map((s, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(s[k.key]).toFixed(1)}`).join('')
          return (
            <g key={k.key}>
              {series.length === 1 && <path d={`${line}L${W},${H - 1}L${x(0)},${H - 1}Z`} fill={k.color} opacity="0.14" />}
              <path d={line} fill="none" stroke={k.color} strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            </g>
          )
        })}
        {point && <line x1={x(at)} x2={x(at)} y1="0" y2={H} stroke="#9aa7bd" strokeWidth="1" vectorEffect="non-scaling-stroke" />}
      </svg>
      {samples.length < 2 && <p className="absolute inset-0 flex items-center justify-center text-xs text-faint">Collecting readings…</p>}
      {point && (
        <div className="pointer-events-none absolute -top-2 z-10 -translate-y-full whitespace-nowrap glass-pop px-2.5 py-1.5 text-xs"
          style={{ left: `${(x(at) / W) * 100}%`, transform: `translate(${-(x(at) / W) * 100}%, -100%)` }}>
          <div className="text-faint">{new Date(point.at).toLocaleTimeString()}</div>
          {series.map((k) => (
            <div key={k.key} className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-sm" style={{ background: k.color }} />
              <span className="text-muted">{k.name}</span>
              <b className="ml-auto pl-3">{format(point[k.key])}</b>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function Meter ({ value, max, label }) {
  const share = max > 0 ? Math.min(100, (value / max) * 100) : 0
  const high = share >= 90
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/[0.08]" role="meter" aria-label={label} aria-valuenow={Math.round(share)} aria-valuemin={0} aria-valuemax={100}>
        <div className={`h-full rounded-full transition-all duration-500 ${high ? 'bg-rose' : 'bg-sky'}`} style={{ width: `${share}%` }} />
      </div>
      <span className={`w-16 text-right text-xs ${high ? 'text-rose' : 'text-faint'}`}>{high ? 'High · ' : ''}{Math.round(share)}%</span>
    </div>
  )
}

function Tile ({ title, value, sub, children }) {
  return (
    <div className="min-w-0 rounded-xl border border-line bg-white/[0.045] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] p-4">
      <p className="eyebrow">{title}</p>
      <p className="mt-1 truncate text-2xl font-bold tracking-tight">{value}</p>
      <p className="mb-3 text-xs text-muted">{sub}</p>
      {children}
    </div>
  )
}

const perSecond = (v) => `${fmtBytes(Math.round(v))}/s`

export default function LiveUsage ({ server }) {
  const running = server.status === 'running'
  const { samples, latest, error } = useUsage(server.uuid, running)
  const memMax = latest?.memLimitMb || server.limits.memoryMb

  return (
    <Card title="Live usage" icon={MdShowChart}
      hint="Read every 5 seconds while this page is open. The charts cover the last five minutes; no history is stored."
      actions={running && !error && <span className="inline-flex items-center gap-1.5 text-xs text-muted"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-mint" />Live</span>}>
      {!running ? <p className="text-sm text-muted">The server is not running. Start it to see usage.</p> : (
        <>
          {error && <p className="mb-3 text-sm text-amber" role="alert">{error}</p>}
          <div className="grid gap-3 lg:grid-cols-3">
            <Tile title="CPU" value={latest ? `${latest.cpuPercent}%` : '–'} sub={`of ${server.limits.cpuCores} core${latest ? ` · ${latest.processes} processes` : ''}`}>
              <Chart label="CPU use" samples={samples} max={100} format={(v) => `${v}%`} series={[{ key: 'cpuPercent', name: 'CPU', color: '#3987e5' }]} />
              <div className="mt-2"><Meter label="CPU" value={latest?.cpuPercent || 0} max={100} /></div>
            </Tile>
            <Tile title="Memory" value={latest ? `${latest.memUsedMb} MB` : '–'} sub={`of ${memMax} MB`}>
              <Chart label="Memory use" samples={samples} max={memMax} format={(v) => `${v} MB`} series={[{ key: 'memUsedMb', name: 'Memory', color: '#3987e5' }]} />
              <div className="mt-2"><Meter label="Memory" value={latest?.memUsedMb || 0} max={memMax} /></div>
            </Tile>
            <Tile title="Network" value={latest ? perSecond(latest.inRate + latest.outRate) : '–'} sub={latest ? `${fmtBytes(latest.netInBytes)} in · ${fmtBytes(latest.netOutBytes)} out since start` : 'in and out'}>
              <Chart label="Network traffic" samples={samples} format={perSecond} series={[{ key: 'inRate', name: 'In', color: '#3987e5' }, { key: 'outRate', name: 'Out', color: '#d95926' }]} />
              <div className="mt-2 flex gap-4 text-xs text-muted">
                <span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-sm bg-sky" />In {latest ? perSecond(latest.inRate) : ''}</span>
                <span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-sm bg-ember" />Out {latest ? perSecond(latest.outRate) : ''}</span>
              </div>
            </Tile>
          </div>
        </>
      )}
    </Card>
  )
}
