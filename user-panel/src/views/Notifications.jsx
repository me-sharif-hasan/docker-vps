import React from 'react'
import { api } from '../api/client'
import Card from '../components/Card'
import useLoad from '../components/useLoad'
import { Button, Notice } from '../components/ui'
import { fmtDate } from '../format'

export default function Notifications ({ onChange }) {
  const { data, error, loading, reload } = useLoad(api.notifications)
  if (loading) return <p className="text-gray-700">Loading…</p>
  const mark = async (id) => { await api.markRead(id); await reload(); onChange && onChange() }
  return (
    <Card title="Notifications" actions={data?.unread > 0 && <Button variant="ghost" onClick={() => mark(null)}>Mark all read</Button>}>
      {error && <Notice kind="error">{error}</Notice>}
      {data?.items.length === 0 && <p className="text-gray-700 text-sm">Nothing yet. We will tell you here about failed backups, plan expiry and anything that affects your server.</p>}
      <ul className="divide-y divide-gray-100">
        {(data?.items || []).map((n) => (
          <li key={n.id} className="py-3">
            <div className="flex items-center gap-2">
              {!n.read && <span aria-label="unread" className="w-2 h-2 rounded-full bg-brand-500 inline-block" />}
              <span className="font-medium text-navy-700 text-sm">{n.title}</span>
              <span className="ml-auto text-xs text-gray-600">{fmtDate(n.createdAt)}</span>
            </div>
            <p className="text-gray-700 text-sm mt-1">{n.body}</p>
            {!n.read && <button className="text-xs text-brand-500 mt-1" onClick={() => mark(n.id)}>Mark read</button>}
          </li>
        ))}
      </ul>
    </Card>
  )
}
