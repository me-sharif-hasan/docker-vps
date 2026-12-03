import React, { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../../api/client'
import Card from '../Card'
import { Badge, Button, CodeBlock, ConfirmAction, Notice, Row, useAction } from '../ui'
import { fmtDate, fmtRemaining } from '../../format'

export default function OverviewTab ({ s, reload }) {
  const navigate = useNavigate()
  const isLab = s.kind === 'lab'
  const power = useAction()
  const [rotated, setRotated] = useState(false)
  const sshCommand = `ssh -i <your-key-file> -p ${s.sshPort} ${s.user}@${s.host}`

  const act = (action) => power.run(async () => { await api.power(s.uuid, action); await reload() })

  return (
    <>
      <Card title={isLab ? 'Free lab' : 'App Server'}>
        <Row label="Status"><Badge status={s.status} /></Row>
        <Row label="Started">{fmtDate(s.createdAt)}</Row>
        <Row label="Time left">{s.timeRemainingSeconds == null ? 'No time limit' : fmtRemaining(s.timeRemainingSeconds)}</Row>
        {!isLab && <Row label="Last backup">{s.lastBackupAt ? fmtDate(s.lastBackupAt) : 'None yet'}</Row>}
        {s.lastBackupError && <Notice kind="error">The last backup failed. We will try again; contact support if it keeps failing.</Notice>}
        {s.status === 'suspended' && <Notice kind="error">This server is suspended. Your data is kept. Open a support ticket to find out why.</Notice>}
      </Card>

      <Card title="Resources" hint="This is a shared server: memory, CPU and disk are limited as shown and shared with other users. It is not a dedicated machine, and you cannot load kernel modules or run nested virtual machines.">
        <Row label="Memory">{s.limits.memoryMb} MB</Row>
        <Row label="CPU">{s.limits.cpuCores} core</Row>
        <Row label="Disk">{s.limits.disk}</Row>
      </Card>

      <Card title="Connect" hint="Your private key stays in the ServerKit app and is never shown here. To use your own key, add its public half under SSH keys.">
        <Row label="Address">{s.host}</Row>
        <Row label="Port">{s.sshPort}</Row>
        <Row label="User">{s.user}</Row>
        <p className="text-gray-700 text-sm mt-3 mb-1">Command</p>
        <CodeBlock>{sshCommand}</CodeBlock>
      </Card>

      {!isLab && (
        <Card title="Power" hint="Stopping saves your files first. Starting can take a minute.">
          {power.error && <Notice kind="error">{power.error}</Notice>}
          <div className="flex gap-2 flex-wrap mb-4">
            <Button variant="ghost" disabled={power.busy || s.status === 'running'} onClick={() => act('start')}>Start</Button>
            <Button variant="ghost" disabled={power.busy || s.status !== 'running'} onClick={() => act('restart')}>Restart</Button>
            <Button variant="ghost" disabled={power.busy || s.status !== 'running'} onClick={() => act('stop')}>Stop</Button>
          </div>
          <ConfirmAction word="REINSTALL" label="Reinstall" busyLabel="Reinstalling…"
            description="Reinstall replaces everything on the disk with a fresh, empty system. The current disk is backed up first, and the reinstall is cancelled if that backup fails."
            onConfirm={async (w) => { await api.power(s.uuid, 'reinstall', w); await reload() }} />
        </Card>
      )}

      {!isLab && (
        <Card title="Access key">
          <ConfirmAction word="ROTATE" label="Replace key" busyLabel="Replacing…" variant="primary"
            description="Replaces the key the ServerKit app uses to log in. Keys you added yourself keep working. The server must be running. After this, open the ServerKit app (or restart it) to get the new key; until then the app's saved key will not work. Sessions that are already open stay connected."
            onConfirm={async (w) => { await api.rotateKey(s.uuid, w); setRotated(true) }} />
          {rotated && <Notice>Key replaced. Open the ServerKit app to get the new key.</Notice>}
        </Card>
      )}

      {isLab && (
        <Card title="End this lab">
          <ConfirmAction word="END" label="End lab" busyLabel="Ending…"
            description="Ending a free lab removes it and everything on it. This cannot be undone."
            onConfirm={async (w) => { await api.power(s.uuid, 'stop', w); navigate('/') }} />
        </Card>
      )}
    </>
  )
}
