import React, { useState } from 'react'
import { api } from '../../api/client'
import Card from '../Card'
import Connections from './Connections'
import { Badge, Button, CodeBlock, ConfirmAction, Notice, Row, useAction } from '../ui'
import { fmtDate } from '../../format'

const size = (bytes) => (bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(2)} GB` : `${(bytes / 1048576).toFixed(1)} MB`)

const PROBLEMS = {
  size: 'The database is over its size limit. To delete data while it is read-only, run: SET default_transaction_read_only = off;',
  lapsed: 'Your Builder plan has ended. The database is read-only for now. Renew to keep the full size.',
  idle: 'Blocked because nothing connected to it. Restore it to keep it.',
  admin: 'Suspended. Open a support ticket to find out more.'
}

export default function DatabaseCard ({ db, onSecret, onChange }) {
  const act = useAction()
  const [sent, setSent] = useState(false)
  const percent = Math.min(100, Math.round((db.usedBytes / db.limitBytes) * 100))
  const run = (fn) => act.run(async () => { await fn(); await onChange() })

  return (
    <Card>
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="font-mono text-lg font-bold">{db.database}</h2>
        <Badge status={db.state === 'active' ? 'running' : 'suspended'}>{db.state.replace('_', ' ')}</Badge>
      </div>
      {db.reason && <Notice kind="warn">{PROBLEMS[db.reason]}</Notice>}
      {act.error && <Notice kind="error">{act.error}</Notice>}
      <Row label="Space">{size(db.usedBytes)} of {size(db.limitBytes)}</Row>
      <div className="my-2 h-2 overflow-hidden rounded-full bg-white/10" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
        <div className={`h-full ${db.warning ? 'bg-amber' : 'bg-mint'}`} style={{ width: `${percent}%` }} />
      </div>
      <Row label="Connections allowed">{db.connectionLimit}</Row>
      <Row label="Last used">{fmtDate(db.lastActiveAt)}</Row>
      <p className="eyebrow mb-2 mt-4">Connection string</p>
      <CodeBlock>{`postgresql://${db.username}:<password>@${db.host}:${db.port}/${db.database}?sslmode=require`}</CodeBlock>
      <Connections id={db.id} />
      <div className="mt-4 flex flex-wrap gap-2">
        {db.reason === 'idle' && <Button disabled={act.busy} onClick={() => run(() => api.restoreDatabase(db.id))}>Restore</Button>}
        <Button variant="ghost" icon={false} disabled={act.busy} onClick={() => act.run(async () => onSecret(await api.resetDatabasePassword(db.id)))}>New password</Button>
        <Button variant="ghost" icon={false} disabled={act.busy || sent} onClick={() => act.run(async () => { await api.emailDatabaseBackup(db.id); setSent(true) })}>{sent ? 'Backup sent' : 'Email me a backup'}</Button>
      </div>
      <div className="mt-5 border-t border-line pt-4">
        <ConfirmAction word={db.database} label="Delete database" description="The data is removed and cannot be recovered." onConfirm={async () => { await api.deleteDatabase(db.id); await onChange() }} />
      </div>
    </Card>
  )
}
