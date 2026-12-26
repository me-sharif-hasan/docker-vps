import React from 'react'
import { Routes, Route, useLocation } from 'react-router-dom'
import Navbar from '../components/navbar/Navbar'
import Sidebar from '../components/sidebar/Sidebar'
import routes from '../routes'
import CommandPalette from '../components/CommandPalette'
import usePolling from '../hooks/usePolling'
import { api } from '../api/client'
import Dashboard from '../views/admin/Dashboard'
import Sessions from '../views/admin/Sessions'
import PersistedLabs from '../views/admin/PersistedLabs'
import Entitlements from '../views/admin/Entitlements'
import Bans from '../views/admin/Bans'
import Activity from '../views/admin/Activity'
import Settings from '../views/admin/Settings'

import Users from '../views/platform/Users'
import Fleet from '../views/platform/Fleet'
import Hosts from '../views/platform/Hosts'
import Plans from '../views/platform/Plans'
import Billing from '../views/platform/Billing'
import Capacity from '../views/platform/Capacity'
import Backups from '../views/platform/Backups'
import Abuse from '../views/platform/Abuse'
import Domains from '../views/platform/Domains'
import Ops from '../views/platform/Ops'
import Audit from '../views/platform/Audit'
import Tickets from '../views/platform/Tickets'
import Admins from '../views/platform/Admins'
import Recovery from '../views/platform/Recovery'
import Registered from '../views/platform/Registered'
import ApiClients from '../views/platform/ApiClients'
import Databases from '../views/platform/Databases'

const pages = {
  '/': Dashboard,
  '/sessions': Sessions,
  '/persisted-labs': PersistedLabs,
  '/entitlements': Entitlements,
  '/bans': Bans,
  '/activity': Activity,
  '/settings': Settings,
  '/users': Users,
  '/fleet': Fleet,
  '/hosts': Hosts,
  '/plans': Plans,
  '/api-clients': ApiClients,
  '/billing': Billing,
  '/capacity': Capacity,
  '/backups': Backups,
  '/abuse': Abuse,
  '/domains': Domains,
  '/databases': Databases,
  '/ops': Ops,
  '/registered': Registered,
  '/recovery': Recovery,
  '/audit': Audit,
  '/tickets': Tickets,
  '/admins': Admins
}

export default function AdminLayout() {
  const location = useLocation()
  const [open, setOpen] = React.useState(false)
  const [search, setSearch] = React.useState(false)
  const { data: me } = usePolling(api.me, 300000, [])
  const { data: tickets } = usePolling(() => api.tickets('open'), 30000, [])
  const waiting = (tickets || []).filter((t) => t.needsReply).length

  React.useEffect(() => {
    const keys = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setSearch((v) => !v) }
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [])

  const route = routes.find(r => r.path === location.pathname) || routes[0]

  return (
    <div className="min-h-full">
      <Sidebar open={open} onClose={() => setOpen(false)} onSearch={() => setSearch(true)} badges={{ '/tickets': waiting }} />
      <main className="px-3 xl:ml-64 xl:px-6">
        <div className="mx-auto max-w-[1500px] pt-3">
          <Navbar onOpenSidenav={() => setOpen(true)} onSearch={() => setSearch(true)} route={route} me={me} waiting={waiting} />
          <div className="min-h-[84vh] pb-8 pt-5">
            <Routes>
              {Object.entries(pages).map(([path, Component]) => (
                // A new search for a user starts the Users page afresh.
                <Route key={path} path={path} element={<Component key={path === '/users' ? location.search : path} />} />
              ))}
            </Routes>
          </div>
        </div>
      </main>
      {search && <CommandPalette onClose={() => setSearch(false)} />}
    </div>
  )
}
