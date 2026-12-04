import React from 'react'
import { Routes, Route, useLocation } from 'react-router-dom'
import Navbar from '../components/navbar/Navbar'
import Sidebar from '../components/sidebar/Sidebar'
import routes from '../routes'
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
  '/billing': Billing,
  '/capacity': Capacity,
  '/backups': Backups,
  '/abuse': Abuse,
  '/domains': Domains,
  '/ops': Ops,
  '/audit': Audit,
  '/tickets': Tickets,
  '/admins': Admins
}

export default function AdminLayout() {
  const location = useLocation()
  const [open, setOpen] = React.useState(window.innerWidth >= 1200)

  React.useEffect(() => {
    const onResize = () => setOpen(window.innerWidth >= 1200)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const currentRoute = routes.find(r => r.path === location.pathname)?.name || 'Dashboard'

  return (
    <div className="flex h-full w-full">
      <Sidebar open={open} onClose={() => setOpen(false)} />
      <div className="h-full w-full bg-lightPrimary dark:!bg-navy-900">
        <main className="mx-[12px] h-full flex-none transition-all md:pr-2 xl:ml-[313px]">
          <div className="h-full">
            <Navbar onOpenSidenav={() => setOpen(true)} brandText={currentRoute} />
            <div className="mx-auto mb-auto h-full min-h-[84vh] p-2 pt-5 md:pr-2">
              <Routes>
                {Object.entries(pages).map(([path, Component]) => (
                  <Route key={path} path={path} element={<Component />} />
                ))}
              </Routes>
            </div>
            <div className="p-3 text-center text-sm text-gray-500 dark:text-white/60">
              ServerKit Labs Admin
            </div>
          </div>
        </main>
      </div>
    </div>
  )
}
