import React, { useCallback, useState } from 'react'
import { MdBackup } from 'react-icons/md'
import { api } from '../../api/client'
import Card from '../Card'
import useLoad from '../useLoad'
import { Button, ConfirmAction, Notice, useAction, Loading, Empty } from '../ui'
import { fmtBytes, fmtDate } from '../../format'

export default function BackupsTab ({ s }) {
  const load = useCallback(() => api.backups(s.uuid), [s.uuid])
  const { data, error, loading, reload } = useLoad(load)
  const make = useAction()
  const dl = useAction()
  const [restoring, setRestoring] = useState(null)
  const [done, setDone] = useState('')

  if (loading) return <Loading />

  const download = (id) => dl.run(async () => { const r = await api.backupDownload(s.uuid, id); window.location.assign(r.url) })

  return (
    <>
      {error && <Notice kind="error">{error}</Notice>}
      {done && <Notice>{done}</Notice>}
      <Card title="Backups" icon={MdBackup} hint={`Automatic backups run about once a day while the server is running. We keep your newest ${data?.retention ?? 3}. A backup copies the disk while the server runs: if an app is writing a database at that moment, stop it first for a clean copy.`} actions={<Button disabled={make.busy || s.status !== 'running'} onClick={() => make.run(async () => { await api.backupNow(s.uuid); setDone('Backup saved.'); await reload() })}>{make.busy ? 'Backing up…' : 'Back up now'}</Button>}>
        {make.error && <Notice kind="error">{make.error}</Notice>}
        {dl.error && <Notice kind="error">{dl.error}</Notice>}
        <p className="text-muted text-sm mb-3">Last backup: {data?.lastBackupAt ? fmtDate(data.lastBackupAt) : 'none yet'}</p>
        {data?.backups?.length === 0 && <Empty icon={MdBackup} title="No backups yet">One runs about once a day while the server is running.</Empty>}
        <ul className="divide-y divide-line">
          {(data?.backups || []).map((b) => (
            <li key={b.id} className="py-2 flex items-center gap-3 flex-wrap text-sm">
              <span className="text-text font-medium">{b.createdAt ? fmtDate(b.createdAt) : 'Earlier backup'}</span>
              <span className="text-muted">{fmtBytes(b.sizeBytes)}</span>
              <span className="ml-auto flex gap-2">
                <Button variant="ghost" disabled={dl.busy} onClick={() => download(b.id)}>Download</Button>
                <Button variant="ghost" onClick={() => setRestoring(restoring === b.id ? null : b.id)}>Restore</Button>
              </span>
              {restoring === b.id && (
                <div className="w-full bg-white/[0.045] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] rounded-lg p-3 mt-2">
                  <ConfirmAction word="RESTORE" label="Restore this backup" busyLabel="Restoring…"
                    description="Your server goes back to this backup. Its current state is saved as a new backup first, so you can undo this. The server restarts."
                    onConfirm={async (w) => { await api.restoreBackup(s.uuid, b.id, w); setRestoring(null); setDone('Restored.'); await reload() }} />
                </div>
              )}
            </li>
          ))}
        </ul>
      </Card>
    </>
  )
}
