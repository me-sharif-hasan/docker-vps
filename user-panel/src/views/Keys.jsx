import React, { useState } from 'react'
import { api } from '../api/client'
import Card from '../components/Card'
import useLoad from '../components/useLoad'
import { Button, Field, Notice, inputClass, useAction } from '../components/ui'
import { fmtDate } from '../format'

export default function Keys ({ servers }) {
  const { data, error, loading, reload } = useLoad(api.keys)
  const add = useAction(); const remove = useAction()
  const [publicKey, setPublicKey] = useState('')
  const [label, setLabel] = useState('')
  const [uuid, setUuid] = useState('')
  const [note, setNote] = useState('')
  const saved = servers.filter((s) => s.kind === 'server')

  if (loading) return <p className="text-gray-700">Loading…</p>

  const submit = async (e) => {
    e.preventDefault()
    const r = await add.run(() => api.addKey(publicKey, label, uuid))
    if (r) {
      setPublicKey(''); setLabel(''); setNote(r.sync.failed > 0 ? `Saved, but ${r.sync.failed} running server(s) could not be updated yet. It will apply the next time they start.` : 'Key added.')
      await reload()
    }
  }

  return (
    <div className="space-y-4">
      {error && <Notice kind="error">{error}</Notice>}
      {note && <Notice>{note}</Notice>}
      <Card title="SSH keys">
        <p className="text-gray-700 text-sm mb-3">
          Add the public half of your own SSH key to log in without the key from the app. We never ask for a private key. Keys apply to saved App Servers, not free labs.
        </p>
        {data?.length === 0 && <p className="text-gray-700 text-sm mb-3">No keys yet.</p>}
        <ul className="divide-y divide-gray-100 mb-4">
          {(data || []).map((k) => (
            <li key={k.keyId} className="py-2 flex items-center gap-3 flex-wrap text-sm">
              <span className="font-medium text-navy-700">{k.label}</span>
              <span className="text-gray-700">{k.type}</span>
              <span className="font-mono text-xs text-gray-700 break-all">{k.fingerprint}</span>
              <span className="text-gray-600 text-xs">{k.uuid ? 'One server' : 'All servers'} · {fmtDate(k.addedAt)}</span>
              <Button variant="ghost" className="ml-auto" disabled={remove.busy} onClick={() => remove.run(async () => { await api.removeKey(k.keyId); await reload() })}>Remove</Button>
            </li>
          ))}
        </ul>
        {remove.error && <Notice kind="error">{remove.error}</Notice>}
      </Card>
      <Card title="Add a key">
        <form onSubmit={submit}>
          <Field label="Public key" hint="Starts with ssh-ed25519, ecdsa-sha2-… or ssh-rsa. One line.">
            <textarea className={`${inputClass} font-mono`} rows={3} value={publicKey} onChange={(e) => setPublicKey(e.target.value)} maxLength={4200} spellCheck={false} />
          </Field>
          <Field label="Name"><input className={inputClass} value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder="My laptop" /></Field>
          <Field label="Use on">
            <select className={inputClass} value={uuid} onChange={(e) => setUuid(e.target.value)}>
              <option value="">All my servers</option>
              {saved.map((s) => <option key={s.uuid} value={s.uuid}>{s.host}:{s.sshPort}</option>)}
            </select>
          </Field>
          {add.error && <Notice kind="error">{add.error}</Notice>}
          <Button disabled={add.busy || !publicKey.trim()}>{add.busy ? 'Adding…' : 'Add key'}</Button>
        </form>
      </Card>
    </div>
  )
}
