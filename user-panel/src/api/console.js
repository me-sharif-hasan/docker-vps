import { getToken, request } from './client'

const base = (id) => `/api/panel/console/${id}`

export const consoleApi = {
  open: (uuid, cols, rows) => request(`/api/panel/servers/${uuid}/console`, { method: 'POST', body: { cols, rows } }),
  input: (id, data) => request(`${base(id)}/input`, { method: 'POST', body: { data } }),
  resize: (id, cols, rows) => request(`${base(id)}/resize`, { method: 'POST', body: { cols, rows } }),
  close: (id) => request(base(id), { method: 'DELETE' })
}

const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))

// The terminal's output as server-sent events. fetch rather than EventSource,
// because the session token travels in a header, never in the address.
export async function readConsole (id, { onOutput, onEnd, signal }) {
  const res = await fetch(`${base(id)}/stream`, { headers: { Authorization: `Bearer ${getToken()}` }, signal })
  if (!res.ok || !res.body) throw new Error('The console could not be reached.')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    pending += decoder.decode(value, { stream: true })
    const events = pending.split('\n\n')
    pending = events.pop()
    for (const event of events) {
      if (!event.startsWith('data: ')) continue
      const message = JSON.parse(event.slice(6))
      if (message.o) onOutput(bytes(message.o))
      if (message.end) { onEnd(message.end); return }
    }
  }
  onEnd('The connection was lost.')
}

// Keystrokes go out one request at a time so they arrive in order; whatever is
// typed meanwhile leaves together with the next one.
export function inputQueue (id, onError) {
  let waiting = ''
  let sending = false
  const flush = async () => {
    if (sending) return
    sending = true
    while (waiting) {
      let size = Math.min(waiting.length, 8000)
      // Never cut a character that takes two code units in half.
      if (size < waiting.length && /[\uD800-\uDBFF]/.test(waiting[size - 1])) size--
      const chunk = waiting.slice(0, size)
      waiting = waiting.slice(size)
      try { await consoleApi.input(id, chunk) } catch (e) { waiting = ''; onError(e) }
    }
    sending = false
  }
  return (data) => { waiting += data; flush() }
}
