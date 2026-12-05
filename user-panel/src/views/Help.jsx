import React from 'react'
import { Link } from 'react-router-dom'
import { MdInfoOutline, MdMonitorHeart, MdSupportAgent, MdTerminal } from 'react-icons/md'
import { api } from '../api/client'
import Card from '../components/Card'
import useLoad from '../components/useLoad'
import { Badge, Loading, PageHeader, Row } from '../components/ui'

export default function Help () {
  const { data, loading } = useLoad(api.help)
  const status = useLoad(api.publicStatus)
  const maintenance = status.data?.maintenance
  return (
    <div className="space-y-5">
      <PageHeader eyebrow="Guides" title="Help" />

      <Card title="Service status" icon={MdMonitorHeart} actions={status.data && <Badge status={maintenance ? 'pending' : 'ok'}>{maintenance ? 'Maintenance' : 'Operational'}</Badge>}>
        <p className="text-sm text-muted">{maintenance ? 'In maintenance: new servers cannot be started right now. Existing servers keep running.' : 'Running normally.'}</p>
      </Card>

      {loading && <Loading />}
      <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
        {(data?.plans || []).map((p) => (
          <Card key={p.planId} title={p.name} premium={p.kind === 'server'}
            hint={data && !data.capabilities.planLimitsApplied ? 'Existing servers keep the limits shown on their own page until they are recreated.' : undefined}>
            <Row label="Memory">{p.memoryMb} MB</Row>
            <Row label="CPU">{p.cpuCores} core</Row>
            <Row label="Disk">{p.diskGb} GB</Row>
            <Row label="Forwarded ports">{p.maxPorts}</Row>
            <Row label="Backups kept">{p.backupRetention}</Row>
            <Row label="Monthly traffic">{p.bandwidthGb ? `${p.bandwidthGb} GB` : 'No limit set yet'}</Row>
          </Card>
        ))}
      </div>

      <Card title="What to expect" icon={MdInfoOutline}>
        <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted">
          <li>Servers are shared. You do not get a dedicated machine, and you cannot load kernel modules or run nested virtual machines.</li>
          <li>Outgoing mail and some other traffic are blocked on every server.</li>
          <li>Free labs are temporary and are removed when their time is up. Only paid App Servers are backed up.</li>
          <li>Websites are served over HTTPS on your own domain; other services use ports we assign.</li>
          <li>UDP is a later feature and needs approval.</li>
        </ul>
      </Card>

      <div className="grid gap-5 md:grid-cols-2">
        <Card title="Connecting" icon={MdTerminal}>
          <p className="text-sm text-muted">Open the Console tab on your server to use a terminal right here, with no key. For your own SSH client, <Link className="link" to="/keys">generate or add a key</Link>, then copy the command from your server page.</p>
        </Card>
        <Card title="Need help?" icon={MdSupportAgent}>
          <p className="text-sm text-muted">Open a <Link className="link" to="/support">support ticket</Link>. To report abuse by a site hosted here, use <Link className="link" to="/report">Report abuse</Link>.</p>
        </Card>
      </div>
    </div>
  )
}
