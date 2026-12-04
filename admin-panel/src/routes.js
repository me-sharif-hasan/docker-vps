import {
  MdDashboard, MdOutlineDns, MdOutlineStorage, MdVerifiedUser,
  MdBlock, MdHistory, MdSettings, MdPeople, MdDns, MdLayers, MdPayments, MdSpeed, MdBackup, MdGppBad, MdLanguage, MdTune, MdFactCheck, MdSupportAgent, MdAdminPanelSettings, MdStorage
} from 'react-icons/md'

// Flat route table, consumed by both the sidebar links and the router in
// App.jsx - one source of truth, same pattern the horizon template uses.
const routes = [
  { name: 'Dashboard', path: '/', icon: MdDashboard },
  { name: 'Sessions', path: '/sessions', icon: MdOutlineDns },
  { name: 'Persisted Labs', path: '/persisted-labs', icon: MdOutlineStorage },
  { name: 'Entitlements', path: '/entitlements', icon: MdVerifiedUser },
  { name: 'Bans', path: '/bans', icon: MdBlock },
  { name: 'Activity', path: '/activity', icon: MdHistory },
  { name: 'Settings', path: '/settings', icon: MdSettings },
  { name: 'Users', path: '/users', icon: MdPeople },
  { name: 'Fleet', path: '/fleet', icon: MdDns },
  { name: 'Hosts', path: '/hosts', icon: MdStorage },
  { name: 'Plans', path: '/plans', icon: MdLayers },
  { name: 'Billing', path: '/billing', icon: MdPayments },
  { name: 'Capacity', path: '/capacity', icon: MdSpeed },
  { name: 'Backups', path: '/backups', icon: MdBackup },
  { name: 'Abuse and UDP', path: '/abuse', icon: MdGppBad },
  { name: 'Domains', path: '/domains', icon: MdLanguage },
  { name: 'Operations', path: '/ops', icon: MdTune },
  { name: 'Audit', path: '/audit', icon: MdFactCheck },
  { name: 'Tickets', path: '/tickets', icon: MdSupportAgent },
  { name: 'Admins', path: '/admins', icon: MdAdminPanelSettings }
]

export default routes
