// Thin fetch wrapper around the real /api/admin/* endpoints
// (routes/admin-routes.js). Every call sends the admin key the user typed
// in on the sign-in screen as the x-admin-key header - checkAdminKey
// (lib/admin-auth.js) is the real server-side gate; there is no bypass or
// offline/demo mode here.

const KEY_STORAGE = 'serverkit_admin_key'

export function getAdminKey() {
  return localStorage.getItem(KEY_STORAGE) || ''
}

export function setAdminKey(key) {
  localStorage.setItem(KEY_STORAGE, key)
}

export function clearAdminKey() {
  localStorage.removeItem(KEY_STORAGE)
}

// Named-admin session token (roles + audit under the admin's own name).
// sessionStorage: closing the tab signs out.
const TOKEN_STORAGE = 'serverkit_admin_token'
export const getAdminToken = () => sessionStorage.getItem(TOKEN_STORAGE) || ''
export const setAdminToken = (t) => sessionStorage.setItem(TOKEN_STORAGE, t)
export const clearAdminToken = () => sessionStorage.removeItem(TOKEN_STORAGE)
export const hasCredentials = () => !!(getAdminToken() || getAdminKey())

export function authHeaders() {
  const token = getAdminToken()
  return token ? { Authorization: `Bearer ${token}` } : { 'x-admin-key': getAdminKey() }
}

class ApiError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

async function request(path, { method = 'GET', body, anon = false } = {}) {
  // Content-Type only when there IS a body: a bodyless DELETE/POST that still
  // says "application/json" is rejected by the server (400 "Body cannot be
  // empty"), which silently broke Force destroy and every bodyless action.
  const hasBody = body !== undefined
  const res = await fetch(path, {
    method,
    headers: { ...(hasBody ? { 'Content-Type': 'application/json' } : {}), ...(anon ? {} : authHeaders()) },
    body: hasBody ? JSON.stringify(body) : undefined
  })

  const json = await res.json().catch(() => null)

  if (res.status === 401 && !anon) {
    clearAdminKey()
    clearAdminToken()
    window.dispatchEvent(new Event('admin-signed-out'))
    throw new ApiError(json?.error || 'Unauthorized', 401)
  }
  if (!res.ok || !json?.success) {
    throw new ApiError(json?.error || `Request failed (${res.status})`, res.status)
  }
  return json.data
}

export const api = {
  customers: (q = '') => request(`/api/admin/customers?q=${encodeURIComponent(q)}`),
  addCustomer: (email) => request('/api/admin/customers', { method: 'POST', body: { email } }),
  setupLink: (accountId) => request(`/api/admin/customers/${accountId}/setup-link`, { method: 'POST' }),
  giveServer: (accountId, terms) => request(`/api/admin/customers/${accountId}/allowances`, { method: 'POST', body: terms }),
  allowanceAction: (id, action, on) => request(`/api/admin/allowances/${id}`, { method: 'POST', body: { action, on } }),
  approveOrder: (id, terms) => request(`/api/admin/orders/${id}/approve`, { method: 'POST', body: terms }),
  rejectOrder: (id, reason) => request(`/api/admin/orders/${id}/reject`, { method: 'POST', body: { reason } }),
  // Stats / sessions
  getStats: () => request('/api/admin/stats'),
  forceDestroyContainer: (containerId) => request(`/api/admin/containers/${containerId}`, { method: 'DELETE' }),

  // Persisted labs
  getPersistedLabs: () => request('/api/admin/persisted-labs'),
  resumePersistedLab: (uuid) => request(`/api/admin/persisted-labs/${uuid}/resume`, { method: 'POST' }),
  forceDeletePersistedLab: (uuid) => request(`/api/admin/persisted-labs/${uuid}`, { method: 'DELETE' }),

  // Settings
  getSettings: () => request('/api/admin/settings'),
  setSkipDebugPackages: (skipDebugPackages) => request('/api/admin/settings', { method: 'POST', body: { skipDebugPackages } }),

  getSessionLimits: () => request('/api/admin/session-limits'),
  setSessionLimits: (body) => request('/api/admin/session-limits', { method: 'POST', body }),

  getPersistedLabConfig: () => request('/api/admin/persisted-lab-config'),
  setPersistedLabConfig: (body) => request('/api/admin/persisted-lab-config', { method: 'POST', body }),

  getDeviceCountries: () => request('/api/admin/devices'),
  getMyIp: () => request('/api/admin/my-ip'),
  moveDevice: (from, to) => request('/api/admin/devices/move', { method: 'POST', body: { from, to } }),

  getDebugWhitelist: () => request('/api/admin/debug-whitelist'),
  addDebugWhitelistIp: (ip) => request('/api/admin/debug-whitelist', { method: 'POST', body: { add: ip } }),
  removeDebugWhitelistIp: (ip) => request('/api/admin/debug-whitelist', { method: 'POST', body: { remove: ip } }),

  // Devices / entitlements
  getProDevices: () => request('/api/admin/pro-devices'),
  addProDevice: (deviceId) => request('/api/admin/pro-devices', { method: 'POST', body: { add: deviceId } }),
  removeProDevice: (deviceId) => request('/api/admin/pro-devices', { method: 'POST', body: { remove: deviceId } }),

  getSubscriberDevices: () => request('/api/admin/subscriber-devices'),
  addSubscriberDevice: (deviceId) => request('/api/admin/subscriber-devices', { method: 'POST', body: { add: deviceId } }),
  removeSubscriberDevice: (deviceId) => request('/api/admin/subscriber-devices', { method: 'POST', body: { remove: deviceId } }),

  getVerifiedEntitlements: () => request('/api/admin/verified-entitlements'),
  revokeVerifiedEntitlement: (deviceId) => request('/api/admin/verified-entitlements/revoke', { method: 'POST', body: { deviceId } }),

  // Bans
  getBans: () => request('/api/admin/bans'),
  addBannedDevice: (deviceId) => request('/api/admin/bans', { method: 'POST', body: { addDeviceId: deviceId } }),
  removeBannedDevice: (deviceId) => request('/api/admin/bans', { method: 'POST', body: { removeDeviceId: deviceId } }),
  addBannedIp: (ip) => request('/api/admin/bans', { method: 'POST', body: { addIp: ip } }),
  removeBannedIp: (ip) => request('/api/admin/bans', { method: 'POST', body: { removeIp: ip } }),

  // Activity / abuse signals
  getActivity: (limit = 200) => request(`/api/admin/activity?limit=${limit}`),
  getSuspicious: () => request('/api/admin/suspicious'),
  getFirewallStatus: () => request('/api/admin/firewall-status'),
  getSnapshotFailures: (limit = 100) => request(`/api/admin/snapshot-failures?limit=${limit}`),

  // ── Platform (App Server) ────────────────────────────────────────────
  login: (username, password, totp) => request('/api/admin/auth/login', { method: 'POST', body: { username, password, totp }, anon: true }),
  me: () => request('/api/admin/auth/me'),
  twoFaStart: () => request('/api/admin/auth/2fa/start', { method: 'POST' }),
  twoFaConfirm: (code) => request('/api/admin/auth/2fa/confirm', { method: 'POST', body: { code } }),
  bootstrap: (username, password) => request('/api/admin/auth/bootstrap', { method: 'POST', body: { username, password } }),
  admins: () => request('/api/admin/admins'),
  createAdmin: (body) => request('/api/admin/admins', { method: 'POST', body }),
  addGithubAdmin: (body) => request('/api/admin/admins/github', { method: 'POST', body }),
  updateAdmin: (id, body) => request(`/api/admin/admins/${id}`, { method: 'PATCH', body }),
  removeAdmin: (id) => request(`/api/admin/admins/${id}`, { method: 'DELETE' }),

  users: (q = '') => request(`/api/admin/users?q=${encodeURIComponent(q)}`),
  user: (id) => request(`/api/admin/users/${id}`),
  cancelUserDeletion: (id) => request(`/api/admin/users/${id}/deletion/cancel`, { method: 'POST' }),
  revokeUserSessions: (id) => request(`/api/admin/users/${id}/sessions/revoke`, { method: 'POST' }),

  fleet: () => request('/api/admin/fleet'),
  fleetAction: (uuid, action) => request(`/api/admin/fleet/${uuid}/${action}`, { method: 'POST' }),

  databases: () => request('/api/admin/databases'),
  saveDatabaseConfig: (body) => request('/api/admin/databases/config', { method: 'POST', body }),
  suspendDatabase: (id) => request(`/api/admin/databases/${id}/suspend`, { method: 'POST' }),
  resumeDatabase: (id) => request(`/api/admin/databases/${id}/resume`, { method: 'POST' }),
  deleteDatabase: (id) => request(`/api/admin/databases/${id}`, { method: 'DELETE' }),
  closeDatabaseConnection: (id, pid) => request(`/api/admin/databases/${id}/connections/${pid}`, { method: 'DELETE' }),
  banDatabase: (id, { reason, everywhere, remove }) => request(`/api/admin/databases/${id}/ban`, { method: 'POST', body: { reason, everywhere, remove } }),
  unbanDatabase: (accountId) => request(`/api/admin/databases/bans/${accountId}`, { method: 'DELETE' }),

  plans: () => request('/api/admin/plans'),
  createPlan: (body) => request('/api/admin/plans', { method: 'POST', body }),
  updatePlan: (id, body) => request(`/api/admin/plans/${id}`, { method: 'PATCH', body }),
  removePlan: (id) => request(`/api/admin/plans/${id}`, { method: 'DELETE' }),

  ledger: () => request('/api/admin/billing/ledger'),
  grants: () => request('/api/admin/billing/grants'),
  createGrant: (body) => request('/api/admin/billing/grants', { method: 'POST', body }),
  revokeGrant: (id) => request(`/api/admin/billing/grants/${id}/revoke`, { method: 'POST' }),

  apiPolicy: () => request('/api/admin/api-policy'),
  saveApiPolicy: (body) => request('/api/admin/api-policy', { method: 'PUT', body }),
  previewApiPolicy: (params, sizes) => request('/api/admin/api-policy/preview', { method: 'POST', body: { params, sizes } }),
  apiClients: () => request('/api/admin/api-clients'),
  apiClient: (id) => request(`/api/admin/api-clients/${id}`),
  createApiClient: (body) => request('/api/admin/api-clients', { method: 'POST', body }),
  updateApiClient: (id, body) => request(`/api/admin/api-clients/${id}`, { method: 'PATCH', body }),
  addApiCredits: (id, credits, reason) => request(`/api/admin/api-clients/${id}/credits`, { method: 'POST', body: { credits, reason } }),
  createApiKey: (id, label) => request(`/api/admin/api-clients/${id}/keys`, { method: 'POST', body: { label } }),
  revokeApiKey: (id, keyId) => request(`/api/admin/api-clients/${id}/keys/${keyId}`, { method: 'DELETE' }),

  capacity: () => request('/api/admin/capacity'),
  backupsOverview: () => request('/api/admin/backups'),

  abuse: () => request('/api/admin/abuse'),
  resolveReport: (id, note) => request(`/api/admin/abuse/reports/${id}/resolve`, { method: 'POST', body: { note } }),
  udp: () => request('/api/admin/udp'),
  decideUdp: (uuid, decision, note) => request(`/api/admin/udp/${uuid}/decision`, { method: 'POST', body: { decision, note } }),
  revokeUdp: (uuid, note) => request(`/api/admin/udp/${uuid}/revoke`, { method: 'POST', body: { note } }),

  subdomains: () => request('/api/admin/subdomains'),
  suspendSubdomain: (name, suspended) => request(`/api/admin/subdomains/${encodeURIComponent(name)}/suspend`, { method: 'POST', body: { suspended } }),
  takedownSubdomain: (name) => request(`/api/admin/subdomains/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  domains: () => request('/api/admin/domains'),
  blockDomain: (domain) => request('/api/admin/domains/block', { method: 'POST', body: { domain } }),
  unblockDomain: (domain) => request('/api/admin/domains/unblock', { method: 'POST', body: { domain } }),
  takedownDomain: (id) => request(`/api/admin/domains/${id}`, { method: 'DELETE' }),

  ops: () => request('/api/admin/ops'),
  setOps: (body) => request('/api/admin/ops/settings', { method: 'POST', body }),
  noticeTargets: () => request('/api/admin/ops/notice-targets'),
  announce: (body) => request('/api/admin/ops/announcements', { method: 'POST', body }),
  removeAnnouncement: (id) => request(`/api/admin/ops/announcements/${id}`, { method: 'DELETE' }),
  testAlert: () => request('/api/admin/ops/test-alert', { method: 'POST' }),
  setCustomerIp: (ip, graceDays, notify) => request('/api/admin/ops/customer-ip', { method: 'POST', body: { ip, graceDays, notify } }),
  setCustomerIpGrace: (ip, graceDays) => request('/api/admin/ops/customer-ip/grace', { method: 'POST', body: { ip, graceDays } }),

  // Hosts (extra machines that run labs)
  hosts: () => request('/api/admin/hosts'),
  hostBootstrap: () => request('/api/admin/hosts/bootstrap'),
  addHost: (body) => request('/api/admin/hosts', { method: 'POST', body }),
  patchHost: (id, body) => request(`/api/admin/hosts/${id}`, { method: 'PATCH', body }),
  removeHost: (id) => request(`/api/admin/hosts/${id}`, { method: 'DELETE' }),
  hostTrustFetch: (id) => request(`/api/admin/hosts/${id}/trust/fetch`, { method: 'POST' }),
  hostTrustConfirm: (id, fingerprint) => request(`/api/admin/hosts/${id}/trust/confirm`, { method: 'POST', body: { fingerprint } }),
  hostSetup: (id) => request(`/api/admin/hosts/${id}/setup`, { method: 'POST' }),
  hostSetupProgress: (id) => request(`/api/admin/hosts/${id}/setup`),
  hostHealthCheck: (id) => request(`/api/admin/hosts/${id}/health-check`, { method: 'POST' }),
  hostsHealthCheckAll: () => request('/api/admin/hosts/health-check', { method: 'POST' }),
  hostsSettings: (body) => request('/api/admin/hosts/settings', { method: 'PUT', body }),
  saveOracle: (body) => request('/api/admin/hosts/oracle', { method: 'PUT', body }),
  proxyImpact: (q) => request(`/api/admin/hosts/proxy/impact?${new URLSearchParams(q)}`),
  proxyMode: (mode, confirm) => request('/api/admin/hosts/proxy/mode', { method: 'PUT', body: { mode, confirm } }),
  proxyCandidate: (body) => request('/api/admin/hosts/proxy/candidate', { method: 'PUT', body }),
  proxyCandidateDrop: () => request('/api/admin/hosts/proxy/candidate', { method: 'DELETE' }),
  proxyTrustFetch: () => request('/api/admin/hosts/proxy/candidate/trust/fetch', { method: 'POST' }),
  proxyTrustConfirm: (fingerprint) => request('/api/admin/hosts/proxy/candidate/trust/confirm', { method: 'POST', body: { fingerprint } }),
  proxyPrepare: () => request('/api/admin/hosts/proxy/candidate/prepare', { method: 'POST' }),
  proxySwitch: (confirm) => request('/api/admin/hosts/proxy/switch', { method: 'POST', body: { confirm } }),
  proxyJob: () => request('/api/admin/hosts/proxy/job'),
  oracleTrustFetch: () => request('/api/admin/hosts/oracle/trust/fetch', { method: 'POST' }),
  oracleTrustConfirm: (fingerprint) => request('/api/admin/hosts/oracle/trust/confirm', { method: 'POST', body: { fingerprint } }),

  audit: (q = '', limit = 200) => request(`/api/admin/audit?limit=${limit}&q=${encodeURIComponent(q)}`),
  verifyAudit: () => request('/api/admin/audit/verify'),

  tickets: (status = '') => request(`/api/admin/tickets${status ? `?status=${status}` : ''}`),
  ticket: (id) => request(`/api/admin/tickets/${id}`),
  replyTicket: (id, body) => request(`/api/admin/tickets/${id}/reply`, { method: 'POST', body: { body } }),
  setTicketStatus: (id, status) => request(`/api/admin/tickets/${id}/status`, { method: 'POST', body: { status } }),
  startTicket: (accountId, body) => request(`/api/admin/users/${accountId}/tickets`, { method: 'POST', body }),
  triageTicket: (id, body) => request(`/api/admin/tickets/${id}/triage`, { method: 'POST', body }),
  noteTicket: (id, body) => request(`/api/admin/tickets/${id}/notes`, { method: 'POST', body: { body } }),
  diagnoseServer: (id, uuid) => request(`/api/admin/tickets/${id}/diagnose`, { method: 'POST', body: { uuid } }),
  fixServer: (id, uuid, action) => request(`/api/admin/tickets/${id}/fix`, { method: 'POST', body: { uuid, action } }),
  openSupportConsole: (id, cols, rows) => request(`/api/admin/tickets/${id}/console`, { method: 'POST', body: { cols, rows } }),
  consoleInput: (id, data) => request(`/api/admin/console/${id}/input`, { method: 'POST', body: { data } }),
  consoleResize: (id, cols, rows) => request(`/api/admin/console/${id}/resize`, { method: 'POST', body: { cols, rows } }),
  consoleClose: (id) => request(`/api/admin/console/${id}`, { method: 'DELETE' })
}

export { ApiError }
