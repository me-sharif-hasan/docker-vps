import React from 'react'
import { api } from '../api/client'
import Card from '../components/Card'
import useLoad from '../components/useLoad'
import { Notice } from '../components/ui'
import { actionLabel, fmtDate } from '../format'

export default function Activity () {
  const { data, error, loading } = useLoad(api.activity)
  if (loading) return <p className="text-gray-700">Loading…</p>
  return (
    <Card title="Activity">
      {error && <Notice kind="error">{error}</Notice>}
      {data?.length === 0 && <p className="text-gray-700 text-sm">Nothing yet.</p>}
      <ul className="divide-y divide-gray-100">
        {(data || []).map((e, i) => (
          <li key={i} className="py-2 flex justify-between gap-3 text-sm">
            <span className="text-navy-700">{actionLabel(e.action)}{e.detail?.hostname ? ` (${e.detail.hostname})` : ''}</span>
            <span className="text-gray-700 shrink-0">{fmtDate(e.at)}</span>
          </li>
        ))}
      </ul>
    </Card>
  )
}
