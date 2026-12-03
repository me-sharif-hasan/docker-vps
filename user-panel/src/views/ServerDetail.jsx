import React, { useCallback, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { api } from '../api/client'
import useLoad from '../components/useLoad'
import { Notice } from '../components/ui'
import OverviewTab from '../components/server/OverviewTab'
import BackupsTab from '../components/server/BackupsTab'
import NetworkTab from '../components/server/NetworkTab'
import DomainsTab from '../components/server/DomainsTab'

const TABS = [['overview', 'Overview'], ['backups', 'Backups'], ['network', 'Ports and access'], ['domains', 'Domains']]

export default function ServerDetail () {
  const { uuid } = useParams()
  const load = useCallback(() => api.server(uuid), [uuid])
  const { data: s, error, loading, reload } = useLoad(load, { pollMs: 10000 })
  const [tab, setTab] = useState('overview')

  if (loading) return <p className="text-gray-700">Loading…</p>
  if (error) return <p className="text-red-600" role="alert">{error} <Link className="underline" to="/">Back</Link></p>

  const saved = s.kind === 'server'
  return (
    <div className="space-y-4">
      <Link to="/" className="text-sm text-brand-500">← Servers</Link>

      {!saved && (
        <Notice>This is a free lab: it is temporary and has no backups, extra ports or domains. A paid App Server keeps your files and adds those.</Notice>
      )}

      {saved && (
        <div role="tablist" className="flex gap-1 flex-wrap">
          {TABS.map(([id, label]) => (
            <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
              className={`px-3 py-2 rounded-lg text-sm font-medium ${tab === id ? 'bg-navy-700 text-white' : 'bg-white text-gray-700'}`}>{label}</button>
          ))}
        </div>
      )}

      {(!saved || tab === 'overview') && <OverviewTab s={s} reload={reload} />}
      {saved && tab === 'backups' && <BackupsTab s={s} />}
      {saved && tab === 'network' && <NetworkTab s={s} reload={reload} />}
      {saved && tab === 'domains' && <DomainsTab s={s} reload={reload} />}
    </div>
  )
}
