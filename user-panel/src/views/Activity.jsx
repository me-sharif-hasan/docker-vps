import React, { useState } from 'react'
import { MdHistory } from 'react-icons/md'
import { api } from '../api/client'
import Card from '../components/Card'
import useLoad from '../components/useLoad'
import { Empty, Loading, Notice, PageHeader } from '../components/ui'
import { actionLabel, fmtAgo, fmtDate } from '../format'

export default function Activity () {
  const { data, error, loading } = useLoad(api.activity)
  const [query, setQuery] = useState('')
  if (loading) return <Loading />
  const shown = (data || []).filter((e) => `${actionLabel(e.action)} ${e.detail?.hostname || ''}`.toLowerCase().includes(query.trim().toLowerCase()))
  return (
    <div>
      <PageHeader eyebrow="Audit trail" title="Activity">
        <input className="input w-56" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter" aria-label="Filter activity" />
      </PageHeader>
      <Card>
        {error && <Notice kind="error">{error}</Notice>}
        {shown.length === 0 && <Empty icon={MdHistory} title={query ? 'Nothing matches' : 'Nothing yet'} />}
        <ol className="ml-1 border-l border-line">
          {shown.map((e, i) => (
            <li key={i} className="relative flex flex-wrap justify-between gap-x-4 py-3 pl-5 text-sm">
              <span className="absolute -left-[4.5px] top-[19px] h-2 w-2 rounded-full bg-gold" aria-hidden="true" />
              <span className="font-medium">{actionLabel(e.action)}{e.detail?.hostname ? ` (${e.detail.hostname})` : ''}</span>
              <span className="text-xs text-muted" title={fmtDate(e.at)}>{fmtAgo(e.at)} · {fmtDate(e.at)}</span>
            </li>
          ))}
        </ol>
      </Card>
    </div>
  )
}
