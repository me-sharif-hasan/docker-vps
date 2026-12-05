import React, { useState } from 'react'
import { MdRestartAlt, MdVpnKey } from 'react-icons/md'
import { api } from '../../api/client'
import Card from '../Card'
import { ConfirmAction, Notice } from '../ui'

export default function SettingsTab ({ s }) {
  const [rotated, setRotated] = useState(false)
  const [reinstalled, setReinstalled] = useState(false)
  return (
    <div className="space-y-5">
      <Card title="Replace the app's access key" icon={MdVpnKey}>
        <p className="mb-4 text-sm text-muted">Use this if you think the key the ServerKit app uses has been exposed. Keys you added yourself keep working.</p>
        {rotated && <Notice kind="good">Key replaced. Open the ServerKit app to get the new key.</Notice>}
        <ConfirmAction word="ROTATE" label="Replace key" busyLabel="Replacing…" variant="primary"
          description="The server must be running. After this, open the ServerKit app (or restart it) to get the new key; until then the app's saved key will not work. Sessions that are already open stay connected."
          onConfirm={async (w) => { await api.rotateKey(s.uuid, w); setRotated(true) }} />
      </Card>

      <Card title="Reinstall" icon={MdRestartAlt} className="border-rose/30">
        <p className="mb-4 text-sm text-muted">Replaces everything on the disk with a fresh, empty system. The current disk is backed up first, and nothing changes if that backup fails.</p>
        {reinstalled && <Notice kind="good">Reinstalled. Your previous disk is under Backups.</Notice>}
        <ConfirmAction word="REINSTALL" label="Reinstall" busyLabel="Reinstalling…"
          onConfirm={async (w) => { await api.power(s.uuid, 'reinstall', w); setReinstalled(true) }} />
      </Card>
    </div>
  )
}
