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

export function statusClass (status) {
  if (['running', 'verified', 'live', 'active', 'ready', 'approved', 'ok'].includes(status)) return 'bg-green-100 text-green-700'
  if (['stopped', 'pending', 'draft', 'requested', 'off', 'misrouted', 'open'].includes(status)) return 'bg-amber-100 text-amber-700'
  return 'bg-red-100 text-red-700'
}

// Plain-language labels for audit entries (no internal names).
const LABELS = {
  signin: 'Signed in', signout: 'Signed out',
  'server.start': 'Started the server', 'server.stop': 'Stopped the server', 'server.restart': 'Restarted the server',
  'server.reinstall': 'Reinstalled the server', 'server.end': 'Ended a free lab',
  'backup.create': 'Made a backup', 'backup.restore': 'Restored a backup', 'backup.download': 'Downloaded a backup',
  'forward.add': 'Added a port', 'forward.on': 'Turned a port on', 'forward.off': 'Turned a port off', 'forward.remove': 'Removed a port',
  'udp.request': 'Asked for UDP access', 'rule.add': 'Added an allowed address', 'rule.remove': 'Removed an allowed address',
  'domain.add': 'Added a domain', 'domain.check': 'Checked a domain', 'domain.remove': 'Removed a domain',
  'key.add': 'Added an SSH key', 'key.rotate': 'Replaced the server access key', 'key.remove': 'Removed an SSH key',
  'ticket.open': 'Opened a support ticket',
  'session.revoke': 'Signed out a device', 'session.revoke_others': 'Signed out other devices',
  'email.link_requested': 'Asked to link an email', 'email.linked': 'Linked an email',
  '2fa.enabled': 'Turned on two-factor sign-in', '2fa.disabled': 'Turned off two-factor sign-in',
  'account.delete_requested': 'Asked to delete the account', 'account.delete_cancelled': 'Cancelled account deletion',
  'account.export': 'Downloaded account data'
}
export const actionLabel = (a) => LABELS[a] || a
