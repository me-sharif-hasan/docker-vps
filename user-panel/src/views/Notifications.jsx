import React from 'react'
import { MdNotificationsNone } from 'react-icons/md'
import { api } from '../api/client'
import Card from '../components/Card'
import useLoad from '../components/useLoad'
import { noticeClass } from '../components/NoticeBar'
import { Button, Empty, Loading, Notice, PageHeader } from '../components/ui'
import { fmtDate } from '../format'

export default function Notifications ({ notices = [], onChange }) {
  const { data, error, loading, reload } = useLoad(api.notifications)
  if (loading) return <Loading />
  const mark = async (id) => { await api.markRead(id); await reload(); onChange && onChange() }
  return (
    <div>
      <PageHeader eyebrow="Inbox" title="Notifications">
        {data?.unread > 0 && <Button variant="ghost" onClick={() => mark(null)}>Mark all read</Button>}
      </PageHeader>
      {notices.length > 0 && (
        <Card title="Notices from ServerKit">
          <ul className="space-y-2">
            {notices.map((a) => (
              <li key={a.id} className={`rounded-xl border p-3 ${noticeClass[a.level] || noticeClass.info}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold">{a.title}</span>
                  <span className="ml-auto text-xs text-faint">{fmtDate(a.createdAt)}</span>
                </div>
                <p className="mt-1 text-sm text-muted">{a.body}</p>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <Card>
        {error && <Notice kind="error">{error}</Notice>}
        {data?.items.length === 0 && <Empty icon={MdNotificationsNone} title="Nothing yet">We will tell you here about failed backups, plan expiry and anything that affects your server.</Empty>}
        <ul className="space-y-2">
          {(data?.items || []).map((n) => (
            <li key={n.id} className={`rounded-xl border p-3 ${n.read ? 'border-line bg-white/[0.045] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]' : 'border-gold/40 bg-gold/5'}`}>
              <div className="flex flex-wrap items-center gap-2">
                {!n.read && <span aria-label="unread" className="inline-block h-2 w-2 rounded-full bg-gold" />}
                <span className="text-sm font-semibold">{n.title}</span>
                <span className="ml-auto text-xs text-faint">{fmtDate(n.createdAt)}</span>
              </div>
              <p className="mt-1 text-sm text-muted">{n.body}</p>
              {!n.read && <button type="button" className="link mt-1 text-xs" onClick={() => mark(n.id)}>Mark read</button>}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  )
}
