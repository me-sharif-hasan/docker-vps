import React from 'react'
import { Link } from 'react-router-dom'
import { MdArrowForward, MdBackup, MdTerminal, MdCheckCircle, MdDns, MdLanguage, MdMemory, MdRadioButtonUnchecked, MdRocketLaunch, MdSdStorage, MdSettingsEthernet, MdSpeed, MdVpnKey } from 'react-icons/md'
import { api } from '../api/client'
import Card from '../components/Card'
import LiveUsage from '../components/LiveUsage'
import useLoad from '../components/useLoad'
import { Badge, CodeBlock, Empty, Loading, Notice, PageHeader, buttonClass } from '../components/ui'
import { fmtAgo, fmtRemaining, serverName, sshCommand } from '../format'

function Hero ({ s }) {
  const saved = s.kind === 'server'
  return (
    <section className={`${saved ? 'panel-premium' : 'panel'} p-5 sm:p-6`}>
      <div className="flex flex-wrap items-start gap-4">
        <span className={`flex h-12 w-12 items-center justify-center rounded-2xl border ${saved ? 'border-gold/30 bg-gold/10 text-gold' : 'border-line bg-white/[0.08] text-muted'}`}>
          <MdDns className="h-6 w-6" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="eyebrow">{saved ? 'Always-on App Server' : 'Temporary free lab'}</p>
          <div className="mt-1 flex flex-wrap items-center gap-3">
            <h2 className="truncate text-xl font-bold sm:text-2xl">{serverName(s)}</h2>
            <Badge status={s.status} />
          </div>
          <p className="mt-1 break-all font-mono text-xs text-muted">{s.user}@{s.host}:{s.sshPort}</p>
          {saved && s.subdomain && (
            <p className="mt-1 break-all font-mono text-xs"><MdLanguage className="mr-1 inline h-3.5 w-3.5 align-text-bottom text-muted" aria-hidden="true" /><a className="link" href={`https://${s.subdomain}`} target="_blank" rel="noreferrer">{s.subdomain}</a></p>
          )}
        </div>
        {s.status === 'running' && <Link to={`/servers/${s.uuid}?tab=console`} className={buttonClass('ghost')}><MdTerminal className="h-4 w-4" aria-hidden="true" />Console</Link>}
        <Link to={`/servers/${s.uuid}`} className={buttonClass('primary')}>Manage<MdArrowForward className="h-4 w-4" aria-hidden="true" /></Link>
      </div>
      <div className="mt-5"><CodeBlock prompt>{sshCommand(s)}</CodeBlock></div>
      <dl className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ['Memory', `${s.limits.memoryMb} MB`, MdMemory],
          ['CPU', `${s.limits.cpuCores} core`, MdSpeed],
          ['Disk', s.limits.disk, MdSdStorage],
          saved ? ['Last backup', s.lastBackupAt ? fmtAgo(s.lastBackupAt) : 'None yet', MdBackup]
            : ['Time left', s.timeRemainingSeconds == null ? 'No limit' : fmtRemaining(s.timeRemainingSeconds), MdBackup]
        ].map(([label, value, Icon]) => (
          <div key={label} className="rounded-xl border border-line bg-white/[0.045] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] px-3 py-2.5">
            <dt className="flex items-center gap-1.5 text-xs text-faint"><Icon className="h-3.5 w-3.5" aria-hidden="true" />{label}</dt>
            <dd className="mt-0.5 truncate text-sm font-semibold">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

// What a new owner should do next, ticked off from real data.
function Setup ({ server }) {
  const keys = useLoad(api.keys)
  const detail = useLoad(React.useCallback(() => api.server(server.uuid), [server.uuid]))
  const steps = [
    { done: (keys.data?.length || 0) > 0, title: 'Add your own SSH key', about: 'Log in from any computer.', to: '/keys', icon: MdVpnKey },
    { done: !!server.lastBackupAt, title: 'Have a backup', about: 'One runs about daily, or make one now.', to: `/servers/${server.uuid}?tab=backups`, icon: MdBackup },
    { done: (detail.data?.domains?.length || 0) > 0, title: 'Connect a domain', about: 'Serve your site on your own name.', to: `/servers/${server.uuid}?tab=domains`, icon: MdLanguage },
    { done: (detail.data?.forwards?.length || 0) > 0, title: 'Forward a port', about: 'For game servers, databases and more.', to: `/servers/${server.uuid}?tab=network`, icon: MdSettingsEthernet }
  ]
  const done = steps.filter((s) => s.done).length
  if (keys.loading || detail.loading || done === steps.length) return null
  return (
    <Card title="Set up your server" icon={MdRocketLaunch} actions={<span className="text-xs text-muted">{done} of {steps.length} done</span>}>
      <ul className="grid gap-2 sm:grid-cols-2">
        {steps.map((s) => (
          <li key={s.title}>
            <Link to={s.to} className="flex h-full items-center gap-3 rounded-xl border border-line bg-white/[0.045] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] p-3 transition hover:border-gold/50">
              {s.done ? <MdCheckCircle className="h-5 w-5 shrink-0 text-mint" aria-label="Done" /> : <MdRadioButtonUnchecked className="h-5 w-5 shrink-0 text-faint" aria-label="To do" />}
              <span className="min-w-0 flex-1">
                <span className={`block text-sm font-semibold ${s.done ? 'text-muted line-through' : ''}`}>{s.title}</span>
                <span className="block text-xs text-faint">{s.about}</span>
              </span>
              <s.icon className="h-4 w-4 shrink-0 text-faint" aria-hidden="true" />
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  )
}

export default function Servers ({ me }) {
  if (me.loading) return <Loading />
  if (me.error) return <Notice kind="error">{me.error}</Notice>

  const { plan, servers } = me.data
  const saved = servers.find((s) => s.kind === 'server')
  const running = servers.filter((s) => s.status === 'running').length
  return (
    <div className="space-y-5">
      <PageHeader eyebrow={plan.name} title="Overview">
        <span className="rounded-full border border-line bg-panel px-3 py-1 text-xs text-muted">{running} of {servers.length} running</span>
      </PageHeader>

      {servers.length === 0 && (
        <Card><Empty icon={MdDns} title="No server yet"><Link className="link" to="/plans">Get a server here</Link>, or start one from the ServerKit app.</Empty></Card>
      )}
      {servers.map((s) => <Hero key={s.uuid} s={s} />)}
      {saved && <LiveUsage server={saved} />}
      {saved && <Setup server={saved} />}

      {plan.kind === 'server' && (
        <Card title="Included in your plan" icon={MdRocketLaunch}>
          <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-5">
            {[[`${plan.memoryMb} MB`, 'memory'], [`${plan.cpuCores}`, 'CPU core'], [`${plan.diskGb} GB`, 'disk'], [plan.maxPorts, 'forwarded ports'], [plan.backupRetention, 'backups kept']].map(([v, l]) => (
              <div key={l}><p className="text-xl font-bold text-gold">{v}</p><p className="text-xs text-muted">{l}</p></div>
            ))}
          </div>
        </Card>
      )}
    </div>
  )
}
