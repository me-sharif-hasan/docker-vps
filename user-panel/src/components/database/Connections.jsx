import React, { useCallback } from 'react'
import { api } from '../../api/client'
import useLoad from '../useLoad'
import { Button, Notice, useAction } from '../ui'
import { fmtDate } from '../../format'

export default function Connections ({ id }) {
  const load = useCallback(() => api.databaseConnections(id), [id])
  const state = useLoad(load, { pollMs: 15000 })
  const act = useAction()
  const items = state.data || []
  const close = (pid) => act.run(async () => { await api.closeDatabaseConnection(id, pid); await state.reload() })

  return (
    <div className="mt-4">
      <p className="eyebrow mb-2">Open connections</p>
      {(state.error || act.error) && <Notice kind="error">{state.error || act.error}</Notice>}
      {!items.length && <p className="text-sm text-muted">Nothing is connected.</p>}
      {items.map((c) => (
        <div key={c.pid} className="flex items-center justify-between gap-3 border-b border-line py-2 text-sm last:border-0">
          <span className="min-w-0 truncate">{c.application || 'Unnamed app'} <span className="text-muted">from {c.client || 'local'} · {c.state} · {fmtDate(c.since)}</span></span>
          <Button variant="ghost" disabled={act.busy} onClick={() => close(c.pid)}>Close</Button>
        </div>
      ))}
    </div>
  )
}
