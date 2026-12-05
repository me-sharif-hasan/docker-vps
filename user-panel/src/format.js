export function fmtRemaining (totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h > 0) return `${h}h ${m}m`
  if (m > 0) return `${m}m ${s % 60}s`
  return `${s}s`
}

export function fmtBytes (n) {
  if (n == null) return '-'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n; let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

export const fmtDate = (ms) => (ms ? new Date(ms).toLocaleString() : '-')

export function statusTone (status) {
  if (['running', 'verified', 'live', 'active', 'ready', 'approved', 'ok'].includes(status)) return 'good'
  if (['stopped', 'pending', 'draft', 'requested', 'off', 'misrouted', 'open'].includes(status)) return 'warn'
  return 'bad'
}

export function fmtAgo (ms, now = Date.now()) {
  if (!ms) return 'never'
  const s = Math.max(0, Math.round((now - ms) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

export const serverName = (s) => (s.kind === 'server' ? (s.name || 'App Server') : 'Free lab')

export const sshCommand = (s, keyFile = '<your-key-file>') => `ssh -i ${keyFile} -p ${s.sshPort} ${s.user}@${s.host}`

// Plain-language labels for audit entries (no internal names).
const LABELS = {
  signin: 'Signed in', signout: 'Signed out',
  'console.open': 'Opened the web console', 'console.close': 'Closed the web console',
  'server.start': 'Started the server', 'server.stop': 'Stopped the server', 'server.restart': 'Restarted the server',
  'server.reinstall': 'Reinstalled the server', 'server.end': 'Ended a free lab',
  'backup.create': 'Made a backup', 'backup.restore': 'Restored a backup', 'backup.download': 'Downloaded a backup',
  'forward.add': 'Added a port', 'forward.on': 'Turned a port on', 'forward.off': 'Turned a port off', 'forward.remove': 'Removed a port',
  'udp.request': 'Asked for UDP access', 'rule.add': 'Added an allowed address', 'rule.remove': 'Removed an allowed address',
  'domain.add': 'Added a domain', 'domain.check': 'Checked a domain', 'domain.remove': 'Removed a domain',
  'key.add': 'Added an SSH key', 'key.rotate': 'Replaced the server access key', 'key.remove': 'Removed an SSH key',
  'ticket.open': 'Opened a support ticket',
  'support.access_allowed': 'Allowed support to open a terminal', 'support.access_removed': 'Removed support terminal access',
  'support.start': 'Support started your server', 'support.restart': 'Support restarted your server', 'support.stop': 'Support stopped your server',
  'support.repair-keys': 'Support repaired your SSH keys', 'support.backup': 'Support made a backup',
  'support.console_opened': 'Support opened a terminal on your server', 'support.console_closed': 'Support closed the terminal',
  'session.revoke': 'Signed out a device', 'session.revoke_others': 'Signed out other devices',
  'email.link_requested': 'Asked to link an email', 'email.linked': 'Linked an email',
  '2fa.enabled': 'Turned on two-factor sign-in', '2fa.disabled': 'Turned off two-factor sign-in',
  'account.delete_requested': 'Asked to delete the account', 'account.delete_cancelled': 'Cancelled account deletion',
  'account.export': 'Downloaded account data'
}
export const actionLabel = (a) => LABELS[a] || a
