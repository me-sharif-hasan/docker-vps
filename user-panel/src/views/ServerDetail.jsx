import React, { Suspense, lazy, useCallback } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { MdArrowBack, MdBackup, MdDashboard, MdLanguage, MdPlayArrow, MdRestartAlt, MdSettings, MdSettingsEthernet, MdStop, MdTerminal } from 'react-icons/md'
import { api } from '../api/client'
import useLoad from '../components/useLoad'
import { Badge, Button, Loading, Notice, useAction } from '../components/ui'
import OverviewTab from '../components/server/OverviewTab'
import BackupsTab from '../components/server/BackupsTab'
import NetworkTab from '../components/server/NetworkTab'
import DomainsTab from '../components/server/DomainsTab'
import SettingsTab from '../components/server/SettingsTab'
import { fmtRemaining, serverName } from '../format'

// The terminal library is only fetched when someone opens a console.
const ConsoleTab = lazy(() => import('../components/server/ConsoleTab'))

const TABS = [
  ['overview', 'Overview', MdDashboard], ['console', 'Console', MdTerminal], ['backups', 'Backups', MdBackup], ['network', 'Ports and access', MdSettingsEthernet],
  ['domains', 'Domains', MdLanguage], ['settings', 'Settings', MdSettings]
]

function Power ({ s, reload }) {
  const power = useAction()
  const act = (action) => power.run(async () => { await api.power(s.uuid, action); await reload() })
  const running = s.status === 'running'
  return (
    <div>
      <div className="flex flex-wrap gap-2">
        <Button variant="ghost" icon={MdPlayArrow} disabled={power.busy || running || s.status === 'suspended'} onClick={() => act('start')}>Start</Button>
        <Button variant="ghost" icon={MdRestartAlt} disabled={power.busy || !running} onClick={() => act('restart')}>Restart</Button>
        <Button variant="ghost" icon={MdStop} disabled={power.busy || !running} onClick={() => act('stop')}>Stop</Button>
      </div>
      <p className="mt-2 text-xs text-muted" role="status">{power.busy ? 'Working… starting can take a minute.' : 'Stopping saves your files first.'}</p>
      {power.error && <p className="mt-1 text-sm text-rose" role="alert">{power.error}</p>}
    </div>
  )
}

export default function ServerDetail () {
  const { uuid } = useParams()
  const load = useCallback(() => api.server(uuid), [uuid])
  const { data: s, error, loading, reload } = useLoad(load, { pollMs: 10000 })
  const [params, setParams] = useSearchParams()

  if (loading) return <Loading />
  if (!s) return <Notice kind="error">{error} <Link className="link" to="/">Back</Link></Notice>

  const saved = s.kind === 'server'
  const wanted = params.get('tab')
  const tabs = saved ? TABS : TABS.slice(0, 2) // a free lab has an overview and a console
  const tab = tabs.some(([id]) => id === wanted) ? wanted : 'overview'
  return (
    <div className="space-y-5">
      <Link to="/" className="inline-flex items-center gap-1 text-sm text-muted hover:text-text"><MdArrowBack className="h-4 w-4" aria-hidden="true" />Overview</Link>

      <header className={`${saved ? 'panel-premium' : 'panel'} flex flex-wrap items-center gap-4 p-5 sm:p-6`}>
        <div className="min-w-0 flex-1">
          <p className="eyebrow">{saved ? 'Always-on App Server' : 'Temporary free lab'}</p>
          <div className="mt-1 flex flex-wrap items-center gap-3">
            <h1 className="truncate text-2xl font-bold tracking-tight sm:text-3xl">{serverName(s)}</h1>
            <Badge status={s.status} />
          </div>
          {saved && s.subdomain && (
            <p className="mt-1 break-all font-mono text-xs"><MdLanguage className="mr-1 inline h-3.5 w-3.5 align-text-bottom text-muted" aria-hidden="true" /><a className="link" href={`https://${s.subdomain}`} target="_blank" rel="noreferrer">{s.subdomain}</a></p>
          )}
          <p className="mt-1 break-all font-mono text-xs text-muted">{s.host}:{s.sshPort}{s.timeRemainingSeconds != null && ` · ${fmtRemaining(s.timeRemainingSeconds)} left`}</p>
        </div>
        {saved && <Power s={s} reload={reload} />}
      </header>

      {error && <Notice kind="warn">Could not refresh: {error}</Notice>}
      {s.status === 'suspended' && <Notice kind="error">This server is suspended. Your data is kept. <Link className="link" to="/support/new">Open a support ticket</Link> to find out why.</Notice>}
      {s.lastBackupError && <Notice kind="error">The last backup failed. We will try again; contact support if it keeps failing.</Notice>}
      {!saved && <Notice>This is a free lab: it is temporary and has no backups, extra ports or domains. A paid App Server keeps your files and adds those.</Notice>}

      <div role="tablist" className="panel no-scrollbar flex gap-1 overflow-x-auto p-1.5">
          {tabs.map(([id, label, Icon]) => (
            <button key={id} role="tab" aria-selected={tab === id} onClick={() => setParams(id === 'overview' ? {} : { tab: id }, { replace: true })}
              className={`flex shrink-0 items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-medium transition ${tab === id ? 'glass-active' : 'glass-hover text-muted'}`}>
              <Icon className="nav-icon h-4 w-4" aria-hidden="true" />{label}
            </button>
          ))}
        </div>

      {tab === 'overview' && <OverviewTab s={s} />}
      {tab === 'console' && <Suspense fallback={<Loading />}><ConsoleTab s={s} /></Suspense>}
      {tab === 'backups' && <BackupsTab s={s} />}
      {tab === 'network' && <NetworkTab s={s} reload={reload} />}
      {tab === 'domains' && <DomainsTab s={s} reload={reload} />}
      {tab === 'settings' && <SettingsTab s={s} />}
    </div>
  )
}
