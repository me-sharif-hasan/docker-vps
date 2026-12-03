import React, { useCallback, useEffect, useState } from 'react'
import { Routes, Route, Navigate, NavLink, useNavigate } from 'react-router-dom'
import { api, getToken, clearToken } from './api/client'
import useLoad from './components/useLoad'
import SignIn from './views/SignIn'
import ReportAbuse from './views/ReportAbuse'
import Servers from './views/Servers'
import ServerDetail from './views/ServerDetail'
import Keys from './views/Keys'
import Notifications from './views/Notifications'
import Activity from './views/Activity'
import Support from './views/Support'
import Account from './views/Account'
import Help from './views/Help'

const navClass = ({ isActive }) =>
  `px-3 py-2 rounded-lg text-sm font-medium ${isActive ? 'bg-brand-500 text-white' : 'text-gray-700 hover:bg-gray-100'}`

const bannerClass = { info: 'bg-blue-50 text-blue-700', warning: 'bg-amber-50 text-amber-700', maintenance: 'bg-amber-100 text-amber-700' }

function Shell ({ onSignOut }) {
  const me = useLoad(api.me, { pollMs: 30000 })
  const unread = me.data?.unreadNotifications || 0
  const pending = me.data?.account?.status === 'deletion_requested'

  return (
    <div className="min-h-full">
      <header className="bg-white shadow-sm">
        <div className="max-w-5xl mx-auto px-4 py-3 flex items-center gap-4 flex-wrap">
          <span className="font-bold text-navy-700 text-lg mr-2">ServerKit Labs</span>
          <nav className="flex gap-1 flex-wrap">
            <NavLink to="/" end className={navClass}>Servers</NavLink>
            <NavLink to="/keys" className={navClass}>SSH keys</NavLink>
            <NavLink to="/notifications" className={navClass}>Notifications{unread > 0 ? ` (${unread})` : ''}</NavLink>
            <NavLink to="/activity" className={navClass}>Activity</NavLink>
            <NavLink to="/support" className={navClass}>Support</NavLink>
            <NavLink to="/account" className={navClass}>Account</NavLink>
            <NavLink to="/help" className={navClass}>Help</NavLink>
          </nav>
          <button onClick={onSignOut} className="ml-auto text-sm text-gray-700 hover:text-navy-700">Sign out</button>
        </div>
      </header>
      {(me.data?.announcements || []).map((a) => (
        <div key={a.id} className={`${bannerClass[a.level] || bannerClass.info} text-sm`}>
          <div className="max-w-5xl mx-auto px-4 py-2"><b>{a.title}.</b> {a.body}</div>
        </div>
      ))}
      {pending && (
        <div className="bg-red-50 text-red-700 text-sm">
          <div className="max-w-5xl mx-auto px-4 py-2">Your account is scheduled for deletion. <NavLink className="underline" to="/account">Cancel it</NavLink></div>
        </div>
      )}
      <main className="max-w-5xl mx-auto px-4 py-6">
        <Routes>
          <Route path="/" element={<Servers me={me} />} />
          <Route path="/servers/:uuid" element={<ServerDetail capabilities={me.data?.capabilities} plan={me.data?.plan} />} />
          <Route path="/keys" element={<Keys servers={me.data?.servers || []} />} />
          <Route path="/notifications" element={<Notifications onChange={me.reload} />} />
          <Route path="/activity" element={<Activity />} />
          <Route path="/support/*" element={<Support servers={me.data?.servers || []} />} />
          <Route path="/account" element={<Account me={me} onSignedOut={onSignOut} />} />
          <Route path="/help" element={<Help />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
    </div>
  )
}

export default function App () {
  const [authed, setAuthed] = useState(!!getToken())
  const navigate = useNavigate()

  useEffect(() => {
    const out = () => setAuthed(false)
    window.addEventListener('panel-signed-out', out)
    return () => window.removeEventListener('panel-signed-out', out)
  }, [])

  const signOut = useCallback(async () => {
    try { await api.signOut() } catch { /* already expired */ }
    clearToken(); setAuthed(false); navigate('/')
  }, [navigate])

  return (
    <Routes>
      <Route path="/report" element={<ReportAbuse />} />
      <Route path="*" element={authed ? <Shell onSignOut={signOut} /> : <SignIn onSignedIn={() => setAuthed(true)} />} />
    </Routes>
  )
}
