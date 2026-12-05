import React from 'react'
import { Link } from 'react-router-dom'
import { FiAlignJustify } from 'react-icons/fi'
import { RiMoonFill, RiSunFill } from 'react-icons/ri'
import { MdLogout, MdSearch, MdSupportAgent } from 'react-icons/md'
import { useAuth } from '../../context/AuthContext'

const iconButton = 'rounded-xl border border-gray-200 p-2 text-gray-700 hover:border-brand-500 dark:border-white/10 dark:bg-white/5 dark:text-white'

export default function Navbar({ onOpenSidenav, onSearch, route, me, waiting }) {
  const [dark, setDark] = React.useState(document.documentElement.classList.contains('dark'))
  const { signOut } = useAuth()
  const toggle = () => {
    document.documentElement.classList.toggle('dark', !dark)
    localStorage.setItem('serverkit_admin_theme', dark ? 'light' : 'dark')
    setDark(!dark)
  }

  return (
    <header className="glass sticky top-3 z-30 flex items-center gap-3 rounded-2xl border px-3 py-2">
      <button type="button" aria-label="Open menu" className={`${iconButton} xl:hidden`} onClick={onOpenSidenav}><FiAlignJustify /></button>
      <div className="min-w-0 leading-tight">
        <p className="text-[11px] font-bold uppercase tracking-widest text-gray-500">{route.group}</p>
        <h1 className="truncate text-lg font-bold text-navy-900 dark:text-white">{route.name}</h1>
      </div>
      <div className="ml-auto flex items-center gap-2">
        {waiting > 0 && (
          <Link to="/tickets" className="inline-flex items-center gap-1.5 rounded-xl bg-brand-500 px-3 py-2 text-xs font-bold">
            <MdSupportAgent className="h-4 w-4" aria-hidden="true" />{waiting}<span className="hidden sm:inline">waiting for reply</span>
          </Link>
        )}
        <button type="button" aria-label="Search" className={iconButton} onClick={onSearch}><MdSearch /></button>
        <button type="button" aria-label={dark ? 'Light theme' : 'Dark theme'} className={iconButton} onClick={toggle}>{dark ? <RiSunFill /> : <RiMoonFill />}</button>
        {me && (
          <span className="hidden text-right leading-tight sm:block">
            <span className="block text-sm font-bold text-navy-900 dark:text-white">{me.username}</span>
            <span className="block text-[11px] capitalize text-gray-500">{me.role}</span>
          </span>
        )}
        <button type="button" aria-label="Sign out" title="Sign out" className={iconButton} onClick={signOut}><MdLogout /></button>
      </div>
    </header>
  )
}
