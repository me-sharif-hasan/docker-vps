import { useEffect, useState } from 'react'
import { Btn, Panel, Rows, Err, Ok, inputCls } from '../../components/kit'
import ConfirmButton from '../../components/ConfirmButton'
import { formatBytes } from '../../utils/format'
import { saveTo, restoreFile, listServers, releaseServer, nightlyStatus, nightlySet } from '../../utils/recovery'

const canSave = typeof window.showDirectoryPicker === 'function'
const isPlatform = (file) => file.name.startsWith('serverkit-platform-')
const label = (s) => [s.name || s.uuid.slice(0, 8), s.email].filter(Boolean).join(' · ')

function Passphrase({ value, onChange, children }) {
  return <input className={inputCls} type="password" autoComplete="off" minLength={10} placeholder={children} aria-label={children} value={value} onChange={(e) => onChange(e.target.value)} />
}

const clock = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}

/* Downloads estimate the total from the last backup; uploads know it. */
function Bar({ item }) {
  const finished = item.status === 'Done'
  const percent = finished ? 100 : item.total && item.bytes ? Math.min(99, Math.floor((item.bytes / item.total) * 100)) : null
  const working = !finished && item.status !== 'Waiting' && item.status !== 'Failed'
  if (percent === null && !working) return '-'
  return (
    <span className="flex items-center gap-2">
      <span role="progressbar" aria-valuenow={percent ?? undefined} aria-valuemin={0} aria-valuemax={100} className="h-2 w-32 overflow-hidden rounded-full bg-gray-200 dark:bg-white/10">
        <span className={`block h-full rounded-full ${finished ? 'bg-green-500' : 'bg-brand-500'} ${percent === null || percent === 99 ? 'animate-pulse' : ''}`} style={{ width: `${percent ?? 100}%` }} />
      </span>
      {percent !== null && <span className="text-xs">{item.approximate && !finished ? '~' : ''}{percent}%</span>}
    </span>
  )
}

function Progress({ items }) {
  // The clock has to move even while nothing arrives.
  const [, tick] = useState(0)
  const running = items.some((i) => i.startedAt && !i.endedAt)
  useEffect(() => {
    if (!running) return undefined
    const timer = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [running])
  if (!items.length) return null
  const done = items.filter((i) => i.status === 'Done').length
  return (
    <>
      <p className="mb-2 text-sm text-gray-500 dark:text-gray-400">{done} of {items.length} finished</p>
      <Rows head={['File', 'Status', 'Progress', 'Size', 'Speed', 'Time']} rows={items.map((i) => {
        const took = i.startedAt ? (i.endedAt || Date.now()) - i.startedAt : 0
        return [
          i.label,
          <span key="s" className={i.status === 'Failed' ? 'text-red-500' : i.status === 'Done' ? 'text-green-600' : ''}>{i.status}{i.error ? `: ${i.error}` : ''}</span>,
          <Bar key="b" item={i} />,
          i.bytes ? `${formatBytes(i.bytes)}${i.total && i.status !== 'Done' ? ` of ${i.approximate ? '~' : ''}${formatBytes(i.total)}` : ''}` : '-',
          i.bytes && took > 1000 && !i.endedAt ? `${formatBytes(i.bytes / (took / 1000))}/s` : '-',
          i.startedAt ? clock(took) : '-'
        ]
      })} />
    </>
  )
}

/* The platform data also goes to cloud storage every night, by itself. */
function Nightly() {
  const [state, setState] = useState(null)
  const [phrase, setPhrase] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { nightlyStatus().then(setState).catch((e) => setError(e.message)) }, [])
  const send = async (body) => {
    setBusy(true); setError('')
    try { setState(await nightlySet(body)); setPhrase(''); setAgain('') } catch (e) { setError(e.message); nightlyStatus().then(setState).catch(() => {}) }
    setBusy(false)
  }
  const turnOn = () => {
    if (phrase.length < 10) return setError('Choose a passphrase of at least 10 characters.')
    if (phrase !== again) return setError('The two passphrases are not the same.')
    return send({ passphrase: phrase })
  }
  return (
    <Panel title="Nightly cloud copy"
      hint="Accounts, purchases, plans, settings and secrets, encrypted and put in your backup storage once a day. The last 14 are kept, under platform-backups. Restore one below like any other platform file."
      note={state?.on ? `On. Last copy: ${state.lastAt ? new Date(state.lastAt).toLocaleString() : 'not yet'}.` : 'Off. If this machine dies, you only have the files you downloaded yourself.'}>
      <Err>{error || (state?.lastError ? `Last try failed: ${state.lastError}` : '')}</Err>
      {state?.on ? (
        <div className="flex flex-wrap gap-2">
          <Btn disabled={busy} onClick={() => send({})}>Copy now</Btn>
          <ConfirmButton label="Turn off" onConfirm={() => send({ off: true })} />
        </div>
      ) : (
        <>
          <div className="mb-3 grid grid-cols-1 gap-2 md:grid-cols-2">
            <Passphrase value={phrase} onChange={setPhrase}>passphrase for the nightly copy</Passphrase>
            <Passphrase value={again} onChange={setAgain}>the same passphrase again</Passphrase>
          </div>
          <Btn disabled={busy || !state} onClick={turnOn}>Turn on</Btn>
        </>
      )}
    </Panel>
  )
}

export default function Recovery() {
  const [servers, setServers] = useState([])
  const [off, setOff] = useState(() => new Set())
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)

  const [passphrase, setPassphrase] = useState('')
  const [again, setAgain] = useState('')
  const [withPlatform, setWithPlatform] = useState(true)
  const [withSource, setWithSource] = useState(true)
  const [saved, setSaved] = useState([])

  const [files, setFiles] = useState([])
  const [openWith, setOpenWith] = useState('')
  const [replace, setReplace] = useState(false)
  const [restored, setRestored] = useState([])

  const load = () => listServers().then(setServers).catch((e) => setError(e.message))
  useEffect(() => { load() }, [])

  // Leaving the page would cut the transfer off.
  useEffect(() => {
    if (!busy) return undefined
    const warn = (e) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [busy])

  const chosen = servers.filter((s) => !off.has(s.uuid))
  const toggle = (uuid) => setOff((prev) => { const next = new Set(prev); next.has(uuid) ? next.delete(uuid) : next.add(uuid); return next })
  const patch = (set) => (index, change) => set((list) => list.map((item, i) => (i === index ? { ...item, ...change } : item)))

  async function download(targets, extras) {
    setError(''); setMessage('')
    if (passphrase.length < 10) return setError('Choose a passphrase of at least 10 characters.')
    if (passphrase !== again) return setError('The two passphrases are not the same.')
    let folder
    try {
      const root = await window.showDirectoryPicker({ mode: 'readwrite' })
      const stamp = new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '')
      folder = await root.getDirectoryHandle(`serverkit-backup-${stamp}`, { create: true })
    } catch (e) { return e.name === 'AbortError' ? undefined : setError(e.message) }

    const jobs = [
      ...(extras.platform ? [{ label: 'Accounts, purchases, settings and secrets', path: '/api/admin/dr/export/platform', passphrase, name: 'serverkit-platform.skdr' }] : []),
      ...targets.map((s) => ({ label: label(s), total: s.estimatedBytes, path: `/api/admin/dr/export/server/${s.uuid}`, passphrase, name: `serverkit-server-${s.uuid.slice(0, 8)}.skdr` })),
      ...(extras.source ? [{ label: 'Source code', path: '/api/admin/dr/export/source', name: 'serverkit-source.tar.gz' }] : [])
    ]
    setSaved(jobs.map((j) => ({ label: j.label, total: j.total, approximate: true, status: 'Waiting' })))
    setBusy(true)
    const update = patch(setSaved)
    let failed = 0
    for (const [i, job] of jobs.entries()) {
      update(i, { status: 'Server is preparing', startedAt: Date.now() })
      try {
        const result = await saveTo(folder, job, (bytes) => update(i, { bytes, status: 'Server is packing and sending' }))
        update(i, { status: 'Done', bytes: result.bytes, endedAt: Date.now() })
      } catch (e) {
        failed += 1
        update(i, { status: 'Failed', error: e.message, endedAt: Date.now() })
      }
    }
    setBusy(false)
    failed ? setError(`${failed} of ${jobs.length} did not download. The rest are complete.`) : setMessage(`Saved ${jobs.length} files in the folder ${folder.name}.`)
    return undefined
  }

  async function restore() {
    setError(''); setMessage('')
    if (openWith.length < 10) return setError('Enter the passphrase the files were saved with.')
    const platform = files.filter(isPlatform)
    if (platform.length > 1) return setError('Choose only one platform file, the newest.')
    // The service restarts after the platform file, so it goes on its own.
    const queue = platform.length ? platform : files
    setRestored(queue.map((f) => ({ label: f.name, total: f.size, status: 'Waiting' })))
    setBusy(true)
    const update = patch(setRestored)
    let failed = 0
    for (const [i, file] of queue.entries()) {
      update(i, { status: 'Uploading', startedAt: Date.now() })
      try {
        await restoreFile(file, { passphrase: openWith, replace }, (bytes) => update(i, { bytes, status: bytes >= file.size ? 'Server is unpacking' : 'Uploading' }))
        update(i, { status: 'Done', endedAt: Date.now() })
      } catch (e) {
        failed += 1
        update(i, { status: 'Failed', error: e.message, endedAt: Date.now() })
      }
    }
    setBusy(false)
    if (failed) setError(`${failed} of ${queue.length} could not be restored.`)
    else if (platform.length) setMessage(`Platform data restored. The service is restarting: wait half a minute, reload, sign in if asked${files.length > 1 ? ', then choose the server files and restore again' : ''}.`)
    else setMessage(`Restored ${queue.length} server${queue.length === 1 ? '' : 's'}.`)
    if (!platform.length) load()
    return undefined
  }

  return (
    <div className="space-y-5">
      <Err>{error}</Err>
      <Ok>{message}</Ok>

      <Nightly />

      <Panel title="Back up to this computer"
        hint="Disks are streamed straight here and never stored on the server. Files are encrypted with your passphrase."
        note="Keep the passphrase somewhere safe. Without it the files cannot be opened by anyone, you included.">
        {!canSave && <Err>Open this page in Chrome or Edge on a computer to save backups to a folder.</Err>}
        <div className="mb-3 grid grid-cols-1 gap-2 md:grid-cols-2">
          <Passphrase value={passphrase} onChange={setPassphrase}>passphrase, 10 characters or more</Passphrase>
          <Passphrase value={again} onChange={setAgain}>the same passphrase again</Passphrase>
        </div>
        <div className="mb-3 flex flex-wrap gap-4 text-sm text-navy-700 dark:text-white">
          <label className="flex items-center gap-2"><input type="checkbox" checked={withPlatform} onChange={(e) => setWithPlatform(e.target.checked)} />Accounts, purchases, settings and secrets</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={withSource} onChange={(e) => setWithSource(e.target.checked)} />Source code</label>
        </div>
        <Rows head={['Include', 'Server', 'State', 'Disk limit', '']} empty="No saved servers."
          rows={servers.map((s) => [
            <input key="c" type="checkbox" aria-label={`Include ${label(s)}`} checked={!off.has(s.uuid)} onChange={() => toggle(s.uuid)} />,
            label(s), s.awaitingImport ? 'waiting for restore' : s.state, s.disk || '-',
            <Btn key="b" kind="ghost" disabled={busy || !canSave || s.awaitingImport} onClick={() => download([s], {})}>Download</Btn>
          ])} />
        <div className="mt-3">
          <Btn disabled={busy || !canSave || (!chosen.length && !withPlatform && !withSource)} onClick={() => download(chosen.filter((s) => !s.awaitingImport), { platform: withPlatform, source: withSource })}>Download selected</Btn>
        </div>
        <div className="mt-3"><Progress items={saved} /></div>
      </Panel>

      <Panel title="Restore from files"
        hint="On a new machine: restore the platform file first, then the server files. A server stays locked until its file is restored, so its owner never gets an empty one."
        note="Platform file first, on its own. Server files after, one or many at once.">
        <div className="mb-3 grid grid-cols-1 gap-2 md:grid-cols-2">
          <input className={inputCls} type="file" multiple accept=".skdr" aria-label="Recovery files" onChange={(e) => { setFiles([...e.target.files]); setRestored([]) }} />
          <Passphrase value={openWith} onChange={setOpenWith}>passphrase of these files</Passphrase>
        </div>
        <label className="mb-3 flex items-center gap-2 text-sm text-navy-700 dark:text-white">
          <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
          Replace what is already here (overwrites current users and server disks)
        </label>
        {replace
          ? <ConfirmButton label="Restore and replace" confirmLabel="Really overwrite?" onConfirm={restore} />
          : <Btn disabled={busy || !files.length} onClick={restore}>Restore</Btn>}
        <div className="mt-3"><Progress items={restored} /></div>
      </Panel>

      {servers.some((s) => s.awaitingImport) && (
        <Panel title="Waiting for their files" hint="These owners cannot use their server until its file is restored.">
          <Rows head={['Server', '']} rows={servers.filter((s) => s.awaitingImport).map((s) => [
            label(s),
            <ConfirmButton key="r" label="Stop waiting" confirmLabel="Use cloud backup or start empty?" onConfirm={() => releaseServer(s.uuid).then(load).catch((e) => setError(e.message))} />
          ])} />
        </Panel>
      )}
    </div>
  )
}
