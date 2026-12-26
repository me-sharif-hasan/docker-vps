import {
  MdDashboard, MdOutlineDns, MdOutlineStorage, MdVerifiedUser,
  MdBlock, MdHistory, MdSettings, MdPeople, MdDns, MdLayers, MdPayments, MdSpeed, MdBackup, MdGppBad, MdLanguage, MdTune, MdApi, MdFactCheck, MdSupportAgent, MdAdminPanelSettings, MdStorage, MdSettingsBackupRestore, MdHowToReg, MdTableChart
} from 'react-icons/md'

// Flat route table, consumed by the sidebar, the command palette and the
// header - one source of truth. Order within a group is the order shown.
const routes = [
  { name: 'Dashboard', path: '/', icon: MdDashboard, group: 'Overview' },
  { name: 'Support', path: '/tickets', icon: MdSupportAgent, group: 'Overview' },
  { name: 'Users', path: '/users', icon: MdPeople, group: 'Customers' },
  { name: 'Registered users', path: '/registered', icon: MdHowToReg, group: 'Customers' },
  { name: 'Billing', path: '/billing', icon: MdPayments, group: 'Customers' },
  { name: 'Entitlements', path: '/entitlements', icon: MdVerifiedUser, group: 'Customers' },
  { name: 'Plans', path: '/plans', icon: MdLayers, group: 'Customers' },
  { name: 'API clients', path: '/api-clients', icon: MdApi, group: 'Customers' },
  { name: 'Fleet', path: '/fleet', icon: MdDns, group: 'Servers' },
  { name: 'Sessions', path: '/sessions', icon: MdOutlineDns, group: 'Servers' },
  { name: 'Persisted Labs', path: '/persisted-labs', icon: MdOutlineStorage, group: 'Servers' },
  { name: 'Hosts', path: '/hosts', icon: MdStorage, group: 'Servers' },
  { name: 'Capacity', path: '/capacity', icon: MdSpeed, group: 'Servers' },
  { name: 'Backups', path: '/backups', icon: MdBackup, group: 'Servers' },
  { name: 'Domains', path: '/domains', icon: MdLanguage, group: 'Servers' },
  { name: 'Databases', path: '/databases', icon: MdTableChart, group: 'Servers' },
  { name: 'Abuse and UDP', path: '/abuse', icon: MdGppBad, group: 'Safety' },
  { name: 'Bans', path: '/bans', icon: MdBlock, group: 'Safety' },
  { name: 'Activity', path: '/activity', icon: MdHistory, group: 'Safety' },
  { name: 'Audit', path: '/audit', icon: MdFactCheck, group: 'Safety' },
  { name: 'Operations', path: '/ops', icon: MdTune, group: 'System' },
  { name: 'Disaster recovery', path: '/recovery', icon: MdSettingsBackupRestore, group: 'System' },
  { name: 'Settings', path: '/settings', icon: MdSettings, group: 'System' },
  { name: 'Admins', path: '/admins', icon: MdAdminPanelSettings, group: 'System' }
]

export default routes
