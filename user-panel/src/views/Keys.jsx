import React, { useState } from 'react'
import { MdAutoAwesome, MdContentPaste, MdDownload, MdUploadFile, MdVpnKey } from 'react-icons/md'
import { api } from '../api/client'
import Card from '../components/Card'
import useLoad from '../components/useLoad'
import { Button, CodeBlock, Empty, Field, Loading, Notice, PageHeader, useAction } from '../components/ui'
import { KEY_TYPES, generateKeyPair, readPastedKey } from '../lib/keygen'
import { fmtDate, serverName, sshCommand } from '../format'

function download (fileName, content) {
  const url = URL.createObjectURL(new Blob([content], { type: 'application/octet-stream' }))
  const a = document.createElement('a'); a.href = url; a.download = fileName; a.click()
  URL.revokeObjectURL(url)
}

const syncNote = (r) => (r.sync.failed > 0
  ? `Saved, but ${r.sync.failed} running server(s) could not be updated yet. It will apply the next time they start.`
  : 'The key is ready to use.')

function UseOn ({ saved, value, onChange }) {
  return (
    <Field label="Use on">
      <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">All my servers</option>
        {saved.map((s) => <option key={s.uuid} value={s.uuid}>{serverName(s)} ({s.host}:{s.sshPort})</option>)}
      </select>
    </Field>
  )
}

// The private key exists only here, in this tab, until the page is left.
function NewKey ({ made, server, onDone }) {
  const [saved, setSaved] = useState(false)
  const command = server ? sshCommand(server, `~/.ssh/${made.fileName}`) : `ssh -i ~/.ssh/${made.fileName} -p <port> <user>@<address>`
  return (
    <div className="animate-rise">
      <Notice kind="warn"><b>Download your private key now.</b> It was made in your browser, we never receive it, and it cannot be shown again after you leave this page.</Notice>
      <div className="flex flex-wrap gap-2">
        <Button icon={MdDownload} onClick={() => { download(made.fileName, made.privateKey); setSaved(true) }}>Download private key</Button>
        <Button variant="ghost" icon={MdDownload} onClick={() => download(`${made.fileName}.pub`, `${made.publicKey}\n`)}>Public key</Button>
        <Button variant="ghost" icon={false} disabled={!saved} onClick={onDone}>I saved it</Button>
      </div>
      <p className="eyebrow mb-2 mt-5">macOS and Linux: move it, protect it, connect</p>
      <CodeBlock>{`mkdir -p ~/.ssh && mv ~/Downloads/${made.fileName} ~/.ssh/ && chmod 600 ~/.ssh/${made.fileName}\n${command}`}</CodeBlock>
      <p className="eyebrow mb-2 mt-4">Windows (PowerShell)</p>
      <CodeBlock>{`mkdir $HOME\\.ssh -Force; mv $HOME\\Downloads\\${made.fileName} $HOME\\.ssh\\\n${command.replace('~/.ssh/', '$HOME\\.ssh\\')}`}</CodeBlock>
      <p className="mt-3 text-xs text-muted">The file has no passphrase. Add one with <span className="font-mono text-text">ssh-keygen -p -f ~/.ssh/{made.fileName}</span></p>
    </div>
  )
}

function Generate ({ saved, onAdded }) {
  const make = useAction()
  const [type, setType] = useState('ed25519')
  const [label, setLabel] = useState('')
  const [uuid, setUuid] = useState('')
  const [made, setMade] = useState(null)

  const submit = async (e) => {
    e.preventDefault()
    await make.run(async () => {
      const name = label.trim() || 'Panel key'
      const pair = await generateKeyPair(type, name)
      const result = await api.addKey(pair.publicKey, name, uuid)
      setMade({ ...pair, note: syncNote(result), server: saved.find((s) => s.uuid === uuid) || saved[0] })
      setLabel('')
      await onAdded()
    })
  }

  return (
    <Card title="Generate a new key" icon={MdAutoAwesome} premium hint="Your browser creates the pair. Only the public half is sent to your server.">
      {made ? (
        <>
          <Notice kind="good">{made.note}</Notice>
          <NewKey made={made} server={made.server} onDone={() => setMade(null)} />
        </>
      ) : (
        <form onSubmit={submit}>
          <div role="radiogroup" aria-label="Key type" className="mb-4 grid gap-2 sm:grid-cols-2">
            {KEY_TYPES.map((k) => (
              <button key={k.id} type="button" role="radio" aria-checked={type === k.id} onClick={() => setType(k.id)}
                className={`rounded-xl border p-3 text-left transition ${type === k.id ? 'border-gold bg-gold/10' : 'border-line bg-white/[0.045] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] hover:border-edge'}`}>
                <span className="block text-sm font-semibold">{k.name}</span>
                <span className="block text-xs text-muted">{k.about}</span>
              </button>
            ))}
          </div>
          <div className="grid gap-x-3 sm:grid-cols-2">
            <Field label="Name"><input className="input" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder="My laptop" /></Field>
            <UseOn saved={saved} value={uuid} onChange={setUuid} />
          </div>
          {make.error && <Notice kind="error">{make.error}</Notice>}
          <Button icon={MdAutoAwesome} disabled={make.busy}>{make.busy ? 'Generating…' : 'Generate key'}</Button>
        </form>
      )}
    </Card>
  )
}

function Paste ({ saved, onAdded }) {
  const add = useAction()
  const [input, setInput] = useState('')
  const [label, setLabel] = useState('')
  const [uuid, setUuid] = useState('')
  const [note, setNote] = useState('')
  const read = readPastedKey(input)

  const submit = async (e) => {
    e.preventDefault()
    const r = await add.run(() => api.addKey(read.publicKey, label, uuid))
    if (r) { setInput(''); setLabel(''); setNote(syncNote(r)); await onAdded() }
  }
  const file = async (e) => {
    const picked = e.target.files?.[0]
    e.target.value = ''
    if (picked && picked.size < 16 * 1024) { setInput(await picked.text()); setNote(''); add.clear() }
  }

  return (
    <Card title="Use a key you already have" icon={MdContentPaste}
      actions={(
        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-white/[0.08] px-3 py-1.5 text-xs font-semibold hover:border-edge">
          <MdUploadFile className="h-4 w-4" aria-hidden="true" />Open .pub file
          <input type="file" accept=".pub,.txt,text/plain" className="sr-only" onChange={file} />
        </label>
      )}>
      {note && <Notice kind="good">{note}</Notice>}
      <form onSubmit={submit}>
        <Field label="Public key" hint="Starts with ssh-ed25519, ecdsa-sha2-… or ssh-rsa. PuTTY public keys work too.">
          <textarea className="input font-mono text-xs" rows={4} value={input} onChange={(e) => { setInput(e.target.value); setNote('') }} maxLength={8000} spellCheck={false} placeholder="ssh-ed25519 AAAA… you@laptop" />
        </Field>
        {read.problem && <Notice kind={read.secret ? 'error' : 'warn'}>{read.problem}</Notice>}
        <div className="grid gap-x-3 sm:grid-cols-2">
          <Field label="Name"><input className="input" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder="My laptop" /></Field>
          <UseOn saved={saved} value={uuid} onChange={setUuid} />
        </div>
        {add.error && <Notice kind="error">{add.error}</Notice>}
        <Button disabled={add.busy || !read.publicKey}>{add.busy ? 'Adding…' : 'Add key'}</Button>
      </form>
    </Card>
  )
}

export default function Keys ({ servers }) {
  const { data, error, loading, reload } = useLoad(api.keys)
  const remove = useAction()
  const [removing, setRemoving] = useState('')
  const saved = servers.filter((s) => s.kind === 'server')
  const where = (k) => (k.uuid ? serverName(saved.find((s) => s.uuid === k.uuid) || { kind: 'server' }) : 'All servers')

  if (loading) return <Loading />

  return (
    <div className="space-y-5">
      <PageHeader eyebrow="Access" title="SSH keys" />
      {error && <Notice kind="error">{error}</Notice>}
      {saved.length === 0 && <Notice>Keys apply to saved App Servers, not free labs. You can add them now and they will be used when you have one.</Notice>}

      <Card title="Your keys" icon={MdVpnKey} actions={<span className="text-xs text-muted">{data?.length || 0} added</span>}>
        {data?.length === 0 && <Empty icon={MdVpnKey} title="No keys yet">Generate one below to connect from your computer.</Empty>}
        <ul className="space-y-2">
          {(data || []).map((k) => (
            <li key={k.keyId} className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-white/[0.045] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] p-3">
              <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-white/[0.08] text-gold"><MdVpnKey className="h-4 w-4" aria-hidden="true" /></span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold">{k.label} <span className="ml-1 rounded border border-line px-1.5 text-[11px] font-normal text-muted">{k.type.replace('ssh-', '')}</span></span>
                <span className="block break-all font-mono text-xs text-faint">{k.fingerprint}</span>
                <span className="block text-xs text-muted">{where(k)} · added {fmtDate(k.addedAt)}</span>
              </span>
              {removing === k.keyId ? (
                <span className="flex gap-2">
                  <Button variant="danger" disabled={remove.busy} onClick={() => remove.run(async () => { await api.removeKey(k.keyId); setRemoving(''); await reload() })}>Remove key</Button>
                  <Button variant="ghost" onClick={() => setRemoving('')}>Cancel</Button>
                </span>
              ) : <Button variant="ghost" onClick={() => setRemoving(k.keyId)}>Remove</Button>}
            </li>
          ))}
        </ul>
        {remove.error && <p className="mt-2 text-sm text-rose" role="alert">{remove.error}</p>}
      </Card>

      <div className="grid items-start gap-5 xl:grid-cols-2">
        <Generate saved={saved} onAdded={reload} />
        <Paste saved={saved} onAdded={reload} />
      </div>
    </div>
  )
}
