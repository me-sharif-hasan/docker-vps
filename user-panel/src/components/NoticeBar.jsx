import React, { useState } from 'react'

const KEY = 'sk_hidden_notices'
export const noticeClass = { info: 'border-sky/30 bg-sky/10', warning: 'border-amber/30 bg-amber/10', maintenance: 'border-amber/50 bg-amber/20', urgent: 'border-rose/40 bg-rose/10' }

const hiddenIds = () => { try { return JSON.parse(localStorage.getItem(KEY)) || [] } catch { return [] } }

// Notices the user has not hidden yet. All of them stay listed under Notifications.
export default function NoticeBar ({ items = [] }) {
  const [hidden, setHidden] = useState(hiddenIds)
  const hide = (id) => {
    const next = [...hidden, id].slice(-200)
    localStorage.setItem(KEY, JSON.stringify(next))
    setHidden(next)
  }
  return items.filter((a) => !hidden.includes(a.id)).map((a) => (
    <div key={a.id} role={a.level === 'urgent' ? 'alert' : 'note'} className={`mb-3 flex items-start gap-3 rounded-xl border px-4 py-3 text-sm ${noticeClass[a.level] || noticeClass.info}`}>
      <span className="flex-1"><b>{a.title}.</b> {a.body}</span>
      <button type="button" aria-label="Hide notice" className="text-muted hover:text-text" onClick={() => hide(a.id)}>✕</button>
    </div>
  ))
}
