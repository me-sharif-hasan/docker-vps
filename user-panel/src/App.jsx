import React, { useCallback, useEffect, useState } from 'react'
import { Routes, Route, Navigate, NavLink, useLocation, useNavigate } from 'react-router-dom'
import {
  MdAddShoppingCart, MdDashboard, MdHelpOutline, MdHistory, MdLogout, MdNotificationsNone, MdPersonOutline, MdSearch, MdStorage, MdSupportAgent, MdVpnKey
} from 'react-icons/md'
import { api, getToken, clearToken } from './api/client'
import useLoad from './components/useLoad'
import CommandPalette from './components/CommandPalette'
import Logo from './components/Logo'
import NoticeBar from './components/NoticeBar'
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
import Store from './views/Store'
import Databases from './views/Databases'

const PAGES = [
  { to: '/', label: 'Overview', icon: MdDashboard },
  { to: '/plans', label: 'Get a server', icon: MdAddShoppingCart },
  { to: '/database', label: 'Database', icon: MdStorage },
  { to: '/keys', label: 'SSH keys', icon: MdVpnKey },
  { to: '/notifications', label: 'Notifications', icon: MdNotificationsNone },
  { to: '/activity', label: 'Activity', icon: MdHistory },
  { to: '/support', label: 'Support', icon: MdSupportAgent },
  { to: '/account', label: 'Account', icon: MdPersonOutline },
  { to: '/help', label: 'Help', icon: MdHelpOutline }
]

function Brand () {
  return (
    <span className="flex items-center gap-2.5">
      <Logo />
      <span className="leading-tight">
        <span className="block text-sm font-bold">ServerKit</span>
        <span className="eyebrow block">Labs console</span>
      </span>
    </span>
  )
}

function Nav ({ unread, horizontal }) {
  return (
    <nav aria-label="Main" className={horizontal ? 'no-scrollbar flex gap-1 overflow-x-auto px-3 pb-2' : 'flex flex-col gap-1'}>
      {PAGES.map(({ to, label, icon: Icon }) => (
        <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) =>
          `flex shrink-0 items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition ${isActive ? 'glass-active' : 'glass-hover text-muted'}`}>
          <Icon className="nav-icon h-[18px] w-[18px]" aria-hidden="true" />
          {label}
          {to === '/notifications' && unread > 0 && <span className="ml-auto rounded-full bg-gold px-1.5 text-[11px] font-bold text-ink">{unread}</span>}
        </NavLink>
      ))}
    </nav>
  )
}

function Shell ({ onSignOut }) {
  const me = useLoad(api.me, { pollMs: 30000 })
  const unread = me.data?.unreadNotifications || 0
  const pending = me.data?.account?.status === 'deletion_requested'
  const plan = me.data?.plan
  const servers = me.data?.servers || []
  const [palette, setPalette] = useState(false)
  const { pathname } = useLocation()
  const closePalette = useCallback(() => setPalette(false), [])

  useEffect(() => {
    const keys = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((v) => !v) }
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [])
  useEffect(() => { window.scrollTo(0, 0) }, [pathname])

  const search = (
    <button type="button" onClick={() => setPalette(true)} className="flex w-full items-center gap-2 rounded-lg border border-line bg-black/30 px-3 py-2 text-sm text-faint hover:border-edge hover:text-muted">
      <MdSearch className="h-4 w-4" aria-hidden="true" />Search<kbd className="ml-auto rounded border border-line px-1.5 text-[10px]">Ctrl K</kbd>
    </button>
  )

  return (
    <div className="min-h-screen lg:pl-64">
      <aside className="fixed inset-y-0 left-0 hidden w-64 flex-col gap-5 overflow-y-auto glass-bar border-r border-line p-4 lg:flex">
        <Brand />
        {search}
        <Nav unread={unread} />
        <div className="mt-auto space-y-3">
          {plan && (
            <div className={`${plan.kind === 'server' ? 'panel-premium' : 'panel'} p-4`}>
              <p className="eyebrow">Your plan</p>
              <p className={`mt-1 font-bold ${plan.kind === 'server' ? 'text-gold' : ''}`}>{plan.name}</p>
              <p className="mt-0.5 text-xs text-muted">{plan.kind === 'server' ? `${plan.memoryMb} MB · ${plan.diskGb} GB disk` : 'Temporary servers'}</p>
            </div>
          )}
          <button type="button" onClick={onSignOut} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm text-muted hover:bg-white/10 hover:text-text">
            <MdLogout className="h-[18px] w-[18px]" aria-hidden="true" />Sign out
          </button>
        </div>
      </aside>

      <header className="sticky top-0 z-40 glass-bar border-b border-line lg:hidden">
        <div className="flex items-center gap-3 px-4 py-3">
          <Brand />
          <button type="button" aria-label="Search" onClick={() => setPalette(true)} className="ml-auto rounded-lg border border-line p-2 text-muted"><MdSearch className="h-4 w-4" aria-hidden="true" /></button>
          <button type="button" aria-label="Sign out" onClick={onSignOut} className="rounded-lg border border-line p-2 text-muted"><MdLogout className="h-4 w-4" aria-hidden="true" /></button>
        </div>
        <Nav unread={unread} horizontal />
      </header>

      <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6 lg:py-9">
        <NoticeBar items={me.data?.announcements} />
        {pending && (
          <div className="mb-3 rounded-xl border border-rose/40 bg-rose/10 px-4 py-3 text-sm">Your account is scheduled for deletion. <NavLink className="link" to="/account">Cancel it</NavLink></div>
        )}
        <div key={pathname.split('/')[1]} className="animate-rise">
          <Routes>
            <Route path="/" element={<Servers me={me} />} />
            <Route path="/servers/:uuid" element={<ServerDetail />} />
            <Route path="/plans" element={<Store onCreated={me.reload} />} />
            <Route path="/database" element={<Databases />} />
            <Route path="/keys" element={<Keys servers={servers} />} />
            <Route path="/notifications" element={<Notifications notices={me.data?.announcements} onChange={me.reload} />} />
            <Route path="/activity" element={<Activity />} />
            <Route path="/support/*" element={<Support servers={servers} />} />
            <Route path="/account" element={<Account me={me} onSignedOut={onSignOut} />} />
            <Route path="/help" element={<Help />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </div>
      </main>

      <CommandPalette open={palette} onClose={closePalette} pages={PAGES} servers={servers} onSignOut={onSignOut} />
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

  // A password link wins over whoever is signed in on this browser.
  const settingUp = window.location.hash.startsWith('#/setup/')

  return (
    <Routes>
      <Route path="/report" element={<ReportAbuse />} />
      <Route path="*" element={authed && !settingUp ? <Shell onSignOut={signOut} /> : <SignIn onSignedIn={() => setAuthed(true)} />} />
    </Routes>
  )
}
