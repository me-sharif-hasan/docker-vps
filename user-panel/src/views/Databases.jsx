import React, { useCallback, useState } from 'react'
import { NavLink } from 'react-router-dom'
import { MdStorage } from 'react-icons/md'
import { api } from '../api/client'
import Card from '../components/Card'
import useLoad from '../components/useLoad'
import DatabaseCard from '../components/database/DatabaseCard'
import { Button, CodeBlock, Empty, Loading, Notice, PageHeader, useAction } from '../components/ui'

const TERMS = 'No backups are kept for you. The service can stop or remove data at any time, without notice. We may email you first, but do not rely on it.'

function Create ({ onCreated }) {
  const act = useAction()
  const [accepted, setAccepted] = useState(false)
  return (
    <Card>
      <Notice kind="warn">{TERMS}</Notice>
      {act.error && <Notice kind="error">{act.error}</Notice>}
      <label className="mb-4 flex items-center gap-2 text-sm">
        <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />I understand
      </label>
      <Button disabled={!accepted || act.busy} onClick={() => act.run(async () => onCreated(await api.createDatabase()))}>Create database</Button>
    </Card>
  )
}

export default function Databases () {
  const state = useLoad(api.databases, { pollMs: 30000 })
  const [secret, setSecret] = useState(null)
  const reload = state.reload
  const reveal = useCallback(async (made) => { setSecret(made); await reload() }, [reload])
  const data = state.data

  if (state.loading) return <Loading />
  return (
    <div className="space-y-4">
      <PageHeader eyebrow="Builder" title="Database" />
      {state.error && <Notice kind="error">{state.error}</Notice>}
      {data && !data.eligible && (
        <Empty icon={MdStorage} title="The web database page is part of Builder">
          Builder includes a 1 GB PostgreSQL database. Subscribe in the ServerKit app. A free database is managed in the app.
        </Empty>
      )}
      {secret && (
        <Card>
          <Notice kind="warn"><b>Copy this now.</b> The password is not stored and cannot be shown again.</Notice>
          <CodeBlock>{`postgresql://${secret.username}:${secret.password}@${secret.host}:${secret.port}/${secret.database}?sslmode=require`}</CodeBlock>
          <Button variant="ghost" icon={false} className="mt-3" onClick={() => setSecret(null)}>I saved it</Button>
        </Card>
      )}
      {data?.eligible && data.items.map((db) => <DatabaseCard key={db.id} db={db} onSecret={reveal} onChange={reload} />)}
      {data?.eligible && !data.items.length && (
        data.hasEmail
          ? (data.available ? <Create onCreated={reveal} /> : <Empty icon={MdStorage} title="Databases are not available right now" />)
          : <Notice>Connect your Google account in <NavLink className="link" to="/account">Account</NavLink> before creating a database.</Notice>
      )}
    </div>
  )
}
