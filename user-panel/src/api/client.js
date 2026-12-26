// Thin wrapper around /api/panel/* (and the two public endpoints). The
// session token comes from signing in with the one-time code shown in the
// ServerKit app. sessionStorage, not localStorage: closing the tab signs the
// user out, which suits a panel that can end servers.

const TOKEN_KEY = 'serverkit_panel_token'

export const getToken = () => sessionStorage.getItem(TOKEN_KEY) || ''
export const setToken = (t) => sessionStorage.setItem(TOKEN_KEY, t)
export const clearToken = () => sessionStorage.removeItem(TOKEN_KEY)

export class ApiError extends Error {
  constructor (message, status) {
    super(message)
    this.status = status
  }
}

export async function request (path, { method = 'GET', body, auth = true } = {}) {
  // Content-Type only when there is a body (see admin-panel/src/api/client.js).
  const hasBody = body !== undefined
  const headers = hasBody ? { 'Content-Type': 'application/json' } : {}
  if (auth) headers.Authorization = `Bearer ${getToken()}`
  const res = await fetch(path, { method, headers, body: hasBody ? JSON.stringify(body) : undefined })
  const json = await res.json().catch(() => null)

  if (res.status === 401 && auth) {
    clearToken()
    window.dispatchEvent(new Event('panel-signed-out'))
  }
  if (!res.ok || !json?.success) {
    throw new ApiError(json?.error || `Request failed (${res.status})`, res.status)
  }
  return json.data
}

const s = (uuid) => `/api/panel/servers/${uuid}`

export const api = {
  // sign-in
  signIn: (code) => request('/api/panel/signin', { method: 'POST', body: { code }, auth: false }),
  signInTotp: (challenge, code) => request('/api/panel/signin/totp', { method: 'POST', body: { challenge, code }, auth: false }),
  signInOptions: () => request('/api/panel/signin/options', { auth: false }),
  signInGoogle: (idToken) => request('/api/panel/signin/google', { method: 'POST', body: { idToken }, auth: false }),
  signInPassword: (email, password) => request('/api/panel/signin/password', { method: 'POST', body: { email, password }, auth: false }),
  signOut: () => request('/api/panel/signout', { method: 'POST' }),
  signInSetup: (token, password) => request('/api/panel/signin/setup', { method: 'POST', body: { token, password }, auth: false }),

  // plans and orders
  store: () => request('/api/panel/store'),
  order: (planId, message) => request('/api/panel/orders', { method: 'POST', body: { planId, message } }),
  cancelOrder: (id) => request(`/api/panel/orders/${id}`, { method: 'DELETE' }),
  createServer: (allowanceId) => request(`/api/panel/allowances/${allowanceId}/create`, { method: 'POST' }),
  publicStatus: () => request('/api/public/status', { auth: false }),
  reportAbuse: (body) => request('/api/public/abuse-report', { method: 'POST', body, auth: false }),

  // overview
  me: () => request('/api/panel/me'),
  server: (uuid) => request(s(uuid)),
  power: (uuid, action, confirm) => request(`${s(uuid)}/power`, { method: 'POST', body: { action, confirm } }),

  usage: (uuid) => request(`${s(uuid)}/usage`),

  rotateKey: (uuid, confirm) => request(`${s(uuid)}/rotate-key`, { method: 'POST', body: { confirm } }),

  // backups
  backups: (uuid) => request(`${s(uuid)}/backups`),
  backupNow: (uuid) => request(`${s(uuid)}/backups`, { method: 'POST' }),
  restoreBackup: (uuid, id, confirm) => request(`${s(uuid)}/backups/restore`, { method: 'POST', body: { id, confirm } }),
  backupDownload: (uuid, id) => request(`${s(uuid)}/backups/${id}/download`),

  // network
  addForward: (uuid, internalPort, protocol = 'tcp') => request(`${s(uuid)}/forwards`, { method: 'POST', body: { internalPort, protocol } }),
  setForward: (uuid, id, enabled) => request(`${s(uuid)}/forwards/${id}`, { method: 'PATCH', body: { enabled } }),
  removeForward: (uuid, id) => request(`${s(uuid)}/forwards/${id}`, { method: 'DELETE' }),
  requestUdp: (uuid, useCase) => request(`${s(uuid)}/udp-request`, { method: 'POST', body: { useCase } }),
  addRule: (uuid, cidr, note) => request(`${s(uuid)}/access-rules`, { method: 'POST', body: { cidr, note } }),
  removeRule: (uuid, id) => request(`${s(uuid)}/access-rules/${id}`, { method: 'DELETE' }),

  // domains
  addDomain: (uuid, hostname) => request(`${s(uuid)}/domains`, { method: 'POST', body: { hostname } }),
  checkDomain: (uuid, id) => request(`${s(uuid)}/domains/${id}/check`, { method: 'POST' }),
  addSubdomain: (uuid, body) => request(`${s(uuid)}/subdomains`, { method: 'POST', body }),
  updateSubdomain: (uuid, name, changes) => request(`${s(uuid)}/subdomains/${encodeURIComponent(name)}`, { method: 'PATCH', body: changes }),
  removeSubdomain: (uuid, name) => request(`${s(uuid)}/subdomains/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  removeDomain: (uuid, id) => request(`${s(uuid)}/domains/${id}`, { method: 'DELETE' }),

  // database
  databases: () => request('/api/panel/databases'),
  createDatabase: () => request('/api/panel/databases', { method: 'POST', body: { acceptTerms: true } }),
  databaseConnections: (id) => request(`/api/panel/databases/${id}/connections`),
  closeDatabaseConnection: (id, pid) => request(`/api/panel/databases/${id}/connections/${pid}`, { method: 'DELETE' }),
  resetDatabasePassword: (id) => request(`/api/panel/databases/${id}/password`, { method: 'POST' }),
  restoreDatabase: (id) => request(`/api/panel/databases/${id}/restore`, { method: 'POST' }),
  emailDatabaseBackup: (id) => request(`/api/panel/databases/${id}/backup`, { method: 'POST' }),
  deleteDatabase: (id) => request(`/api/panel/databases/${id}`, { method: 'DELETE' }),

  // keys
  keys: () => request('/api/panel/keys'),
  addKey: (publicKey, label, uuid) => request('/api/panel/keys', { method: 'POST', body: { publicKey, label, uuid: uuid || null } }),
  removeKey: (id) => request(`/api/panel/keys/${id}`, { method: 'DELETE' }),

  // notifications / activity / help
  notifications: () => request('/api/panel/notifications'),
  markRead: (id) => request('/api/panel/notifications/read', { method: 'POST', body: { id: id || null } }),
  activity: () => request('/api/panel/activity'),
  help: () => request('/api/panel/help'),

  // support
  tickets: () => request('/api/panel/tickets'),
  ticket: (id) => request(`/api/panel/tickets/${id}`),
  openTicket: (subject, body, uuid) => request('/api/panel/tickets', { method: 'POST', body: { subject, body, uuid: uuid || null } }),
  replyTicket: (id, body) => request(`/api/panel/tickets/${id}/reply`, { method: 'POST', body: { body } }),
  ticketAccess: (id, allow) => request(`/api/panel/tickets/${id}/access`, { method: 'POST', body: { allow } }),
  closeTicket: (id) => request(`/api/panel/tickets/${id}/close`, { method: 'POST' }),

  // account
  sessions: () => request('/api/panel/sessions'),
  revokeSession: (id) => request(`/api/panel/sessions/${id}`, { method: 'DELETE' }),
  revokeOthers: () => request('/api/panel/sessions/revoke-others', { method: 'POST' }),
  linkEmail: (email) => request('/api/panel/account/email', { method: 'POST', body: { email } }),
  confirmEmail: (code) => request('/api/panel/account/email/confirm', { method: 'POST', body: { code } }),
  totpStart: () => request('/api/panel/account/2fa/start', { method: 'POST' }),
  totpConfirm: (code) => request('/api/panel/account/2fa/confirm', { method: 'POST', body: { code } }),
  totpDisable: (code) => request('/api/panel/account/2fa/disable', { method: 'POST', body: { code } }),
  deleteAccount: (confirm) => request('/api/panel/account/delete', { method: 'POST', body: { confirm } }),
  cancelDelete: () => request('/api/panel/account/delete/cancel', { method: 'POST' }),
  exportData: () => request('/api/panel/account/export')
}
