import React from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { MdDeleteOutline, MdLanguage, MdMemory, MdTerminal } from 'react-icons/md'
import { api } from '../../api/client'
import Card from '../Card'
import LiveUsage from '../LiveUsage'
import { CodeBlock, ConfirmAction, CopyButton, Row } from '../ui'
import { fmtDate, fmtRemaining, sshCommand } from '../../format'

function Copyable ({ value }) {
  return <span className="inline-flex items-center gap-2 font-mono text-xs">{value}<CopyButton value={String(value)} label="" /></span>
}

export default function OverviewTab ({ s }) {
  const navigate = useNavigate()
  const isLab = s.kind === 'lab'
  const config = `Host serverkit\n  HostName ${s.host}\n  Port ${s.sshPort}\n  User ${s.user}\n  IdentityFile ~/.ssh/serverkit_ed25519`

  return (
    <div className="space-y-5">
      <LiveUsage server={s} />

      <div className="grid gap-5 lg:grid-cols-5">
        <Card title="Connect" icon={MdTerminal} className="lg:col-span-3" hint="Your app key stays in the ServerKit app and is never shown here. To connect from a computer, generate or add your own key under SSH keys.">
          <Row label="Address"><Copyable value={s.host} /></Row>
          <Row label="Port"><Copyable value={s.sshPort} /></Row>
          <Row label="User"><Copyable value={s.user} /></Row>
          <p className="eyebrow mb-2 mt-4">Command</p>
          <CodeBlock prompt>{sshCommand(s)}</CodeBlock>
          {!isLab && (
            <>
              <p className="eyebrow mb-2 mt-4">~/.ssh/config, then just: ssh serverkit</p>
              <CodeBlock>{config}</CodeBlock>
              <p className="mt-3 text-xs text-muted">No key on this computer? Use the <Link className="link" to="?tab=console">web console</Link>, or <Link className="link" to="/keys">generate a key</Link>.</p>
            </>
          )}
        </Card>

        <Card title="Specification" icon={MdMemory} className="lg:col-span-2" hint="This is a shared server: memory, CPU and disk are limited as shown and shared with other users. It is not a dedicated machine, and you cannot load kernel modules or run nested virtual machines.">
          <Row label="Memory">{s.limits.memoryMb} MB</Row>
          <Row label="CPU">{s.limits.cpuCores} core</Row>
          <Row label="Disk">{s.limits.disk}</Row>
          <Row label="Started">{fmtDate(s.createdAt)}</Row>
          <Row label="Time left">{s.timeRemainingSeconds == null ? 'No time limit' : fmtRemaining(s.timeRemainingSeconds)}</Row>
          {!isLab && <Row label="Last backup">{s.lastBackupAt ? fmtDate(s.lastBackupAt) : 'None yet'}</Row>}
        </Card>
      </div>

      {!isLab && s.subdomain && (
        <Card title="Web address" icon={MdLanguage} hint="Your server's own address on the internet. It forwards HTTPS traffic to port 443 inside your server, and your server handles its own certificate.">
          <Row label="Address">
            <span className="inline-flex items-center gap-2 font-mono text-xs">
              <a className="link" href={`https://${s.subdomain}`} target="_blank" rel="noreferrer">https://{s.subdomain}</a>
              <CopyButton value={`https://${s.subdomain}`} label="" />
            </span>
          </Row>
          <p className="mt-3 text-xs text-muted">Run a web service on port 443 and it is live here. Until then, visitors see a "Deploy your project" page.</p>
        </Card>
      )}

      {isLab && (
        <Card title="End this lab" icon={MdDeleteOutline}>
          <ConfirmAction word="END" label="End lab" busyLabel="Ending…"
            description="Ending a free lab removes it and everything on it. This cannot be undone."
            onConfirm={async (w) => { await api.power(s.uuid, 'stop', w); navigate('/') }} />
        </Card>
      )}
    </div>
  )
}
