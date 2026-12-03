import React from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api/client'
import Card from '../components/Card'
import useLoad from '../components/useLoad'
import { Row } from '../components/ui'

export default function Help () {
  const { data, loading } = useLoad(api.help)
  const status = useLoad(api.publicStatus)
  return (
    <div className="space-y-4">
      <Card title="Service status">
        <p className="text-sm text-gray-700">{status.data?.maintenance ? 'In maintenance: new servers cannot be started right now. Existing servers keep running.' : 'Running normally.'}</p>
      </Card>

      <Card title="Plans and limits">
        {loading && <p className="text-gray-700 text-sm">Loading…</p>}
        {(data?.plans || []).map((p) => (
          <div key={p.planId} className="mb-4 last:mb-0">
            <p className="font-bold text-navy-700 text-sm mb-1">{p.name}</p>
            <Row label="Memory">{p.memoryMb} MB</Row>
            <Row label="CPU">{p.cpuCores} core</Row>
            <Row label="Disk">{p.diskGb} GB</Row>
            <Row label="Forwarded ports">{p.maxPorts}</Row>
            <Row label="Backups kept">{p.backupRetention}</Row>
            <Row label="Monthly traffic">{p.bandwidthGb ? `${p.bandwidthGb} GB` : 'No limit set yet'}</Row>
          </div>
        ))}
        {data && !data.capabilities.planLimitsApplied && (
          <p className="text-gray-600 text-xs mt-3">Existing servers keep the limits shown on their own page until they are recreated.</p>
        )}
      </Card>

      <Card title="What to expect">
        <ul className="text-gray-700 text-sm list-disc pl-5 space-y-1">
          <li>Servers are shared. You do not get a dedicated machine, and you cannot load kernel modules or run nested virtual machines.</li>
          <li>Outgoing mail and some other traffic are blocked on every server.</li>
          <li>Free labs are temporary and are removed when their time is up. Only paid App Servers are backed up.</li>
          <li>Websites are served over HTTPS on your own domain; other services use ports we assign.</li>
          <li>UDP is a later feature and needs approval.</li>
        </ul>
      </Card>

      <Card title="Connecting">
        <p className="text-gray-700 text-sm">
          The ServerKit app is the easiest way to connect. For your own SSH client, your server page shows the address, port and user; the private key stays in the app, or add your own public key under SSH keys.
        </p>
      </Card>

      <Card title="Need help?">
        <p className="text-gray-700 text-sm">Open a <Link className="underline text-brand-500" to="/support">support ticket</Link>. To report abuse by a site hosted here, use <Link className="underline text-brand-500" to="/report">Report abuse</Link>.</p>
      </Card>
    </div>
  )
}
