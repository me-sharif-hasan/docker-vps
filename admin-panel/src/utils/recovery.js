// Moving recovery files between the server and this computer's disk.
import { authHeaders } from '../api/client'

const BIG_PIECE = 8 * 1024 * 1024
// Fits under a web server that only accepts 1 MB per request.
const SMALL_PIECE = 900 * 1024
const HEADER_BYTES = 25

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function call(path, { method = 'GET', body, json } = {}) {
  const res = await fetch(path, {
    method,
    headers: { ...authHeaders(), ...(json ? { 'Content-Type': 'application/json' } : body ? { 'Content-Type': 'application/octet-stream' } : {}) },
    body: json ? JSON.stringify(json) : body
  })
  const out = await res.json().catch(() => null)
  if (!res.ok || !out?.success) throw Object.assign(new Error(out?.error || `Request failed (${res.status})`), { status: res.status })
  return out.data
}

/* A recovery file is a run of sealed pieces and the last one is marked, so a
   download that stopped early can be told apart from a complete one. */
function completenessCheck() {
  let skip = HEADER_BYTES
  let word = []
  let last = false
  return {
    add(bytes) {
      let i = 0
      while (i < bytes.length) {
        if (skip) {
          const step = Math.min(skip, bytes.length - i)
          skip -= step
          i += step
          continue
        }
        word.push(bytes[i++])
        if (word.length === 4) {
          const value = ((word[0] << 24) | (word[1] << 16) | (word[2] << 8) | word[3]) >>> 0
          last = value >= 0x80000000
          skip = last ? value - 0x80000000 : value
          word = []
        }
      }
    },
    complete: () => last && skip === 0 && word.length === 0
  }
}

/* Streams one download into [folder]. A file that fails is not left behind. */
export async function saveTo(folder, { path, passphrase, name }, onProgress) {
  const res = await fetch(path, {
    method: passphrase ? 'POST' : 'GET',
    headers: { ...authHeaders(), ...(passphrase ? { 'Content-Type': 'application/json' } : {}) },
    body: passphrase ? JSON.stringify({ passphrase }) : undefined
  })
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `Request failed (${res.status})`)
  const filename = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || name
  const handle = await folder.getFileHandle(filename, { create: true })
  const writable = await handle.createWritable()
  const check = passphrase ? completenessCheck() : null
  let received = 0
  try {
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      check?.add(value)
      await writable.write(value)
      received += value.length
      onProgress(received)
    }
    if (check && !check.complete()) throw new Error('The download stopped before the end')
    await writable.close()
  } catch (err) {
    await writable.abort().catch(() => {})
    await folder.removeEntry(filename).catch(() => {})
    throw err
  }
  return { filename, bytes: received }
}

/* Uploads one file in pieces, then waits for the server to finish with it. */
export async function restoreFile(file, { passphrase, replace }, onProgress) {
  const { sessionId } = await call('/api/admin/dr/restore', { method: 'POST', json: { passphrase, replace } })
  const base = `/api/admin/dr/restore/${sessionId}`
  let size = BIG_PIECE
  let offset = 0
  let seq = 0
  let failures = 0
  while (offset < file.size) {
    try {
      await call(`${base}/chunk?seq=${seq}`, { method: 'PUT', body: file.slice(offset, offset + size) })
    } catch (err) {
      // Refused for its size, which some proxies show only as a lost connection.
      if (size === BIG_PIECE && seq === 0 && (!err.status || err.status === 413)) { size = SMALL_PIECE; continue }
      if (err.status === 409 || err.status === 404 || err.status === 401 || ++failures > 5) throw err
      await sleep(2000 * failures)
      continue
    }
    failures = 0
    offset += size
    seq += 1
    onProgress(Math.min(offset, file.size))
  }
  await call(`${base}/finish`, { method: 'POST' })
  for (;;) {
    await sleep(2000)
    const status = await call(base)
    if (status.state === 'done') return status.result
    if (status.state === 'failed') throw new Error(status.error)
  }
}

export const nightlyStatus = () => call('/api/admin/dr/nightly')
export const nightlySet = (body) => call('/api/admin/dr/nightly', { method: 'POST', json: body })
export const listServers = () => call('/api/admin/dr/servers').then((d) => d.servers)
export const releaseServer = (uuid) => call(`/api/admin/dr/release/${uuid}`, { method: 'POST' })
