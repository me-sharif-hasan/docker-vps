'use strict'

const fs = require('fs')
const http = require('http')
const path = require('path')

// The HTTP side of a server's extra addresses ("managed" mode). nginx ends
// HTTPS for *.<sitesDomain> with the platform's wildcard certificate and hands
// the plain request here, on loopback only. We look at the Host header, find
// the address, and send the request to its port inside the lab through the
// relay in lib/lab-net.js. Anything that is not a live managed address gets
// the "Deploy your project" page.

const EDGE_PORT = Number(process.env.EDGE_PORT || 9092)
const LANDING = path.join(__dirname, '..', 'landing')
const ASSETS = { '/logo.png': ['logo.png', 'image/png'], '/favicon.ico': ['favicon.ico', 'image/x-icon'] }
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

function hostOf (req) { return String(req.headers.host || '').split(':')[0].toLowerCase() }

function labelUnder (host, domain) {
  if (!host || !domain || !host.endsWith(`.${domain}`)) return null
  const label = host.slice(0, -domain.length - 1)
  return /^[a-z0-9-]+$/.test(label) ? label : null
}

// deps: { domain(), lookup(name), record(uuid), connect(uuid, port), store, home() }
function defaultDeps () {
  const parked = fs.readFileSync(path.join(LANDING, 'parked.html'), 'utf8')
  const store = process.env.PLAY_STORE_URL || 'https://play.google.com/store/apps/details?id=com.iishanto.servermanager'
  return {
    domain: () => require('../settings').settings.sitesDomain,
    lookup: (name) => require('./platform/subdomains').lookup(name),
    custom: (host) => require('../settings').settings.domainRoutingEnabled ? require('./platform/subdomains').lookupHost(host) : null,
    record: (uuid) => require('./persisted-lab-store').findByUuid(uuid),
    connect: (uuid, port) => require('./lab-net').connect(uuid, port),
    page: (home) => parked.split('__STORE_URL__').join(store.replace(/"/g, '&quot;')).split('__HOME_URL__').join(home),
    asset: (file) => fs.readFileSync(path.join(LANDING, file))
  }
}

// Which lab port a request is for, or null (then: parked page).
function resolve (req, deps) {
  const host = hostOf(req)
  const label = labelUnder(host, deps.domain())
  const entry = label ? deps.lookup(label) : (deps.custom ? deps.custom(host) : null)
  if (!entry || entry.mode !== 'managed') return null
  const rec = deps.record(entry.uuid)
  if (!rec || rec.state !== 'running' || (rec.hostId && rec.hostId !== 'local')) return null
  return { uuid: entry.uuid, port: entry.port }
}

function parked (req, res, deps, status = 200) {
  const asset = ASSETS[req.url.split('?')[0]]
  if (asset && status === 200) {
    try { return res.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'public, max-age=3600' }).end(deps.asset(asset[0])) } catch { /* fall through */ }
  }
  const domain = deps.domain()
  const body = deps.page(domain ? `https://${domain}/` : '/')
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'X-Content-Type-Options': 'nosniff', ...(status === 502 ? { 'Retry-After': '10' } : {}) })
  res.end(req.method === 'HEAD' ? undefined : body)
}

function forwardHeaders (req, host) {
  const out = {}
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) out[k] = v
  out['x-forwarded-proto'] = 'https'
  out['x-forwarded-host'] = host
  return out
}

function createServer (deps = defaultDeps()) {
  const server = http.createServer(async (req, res) => {
    const target = resolve(req, deps)
    if (!target) return parked(req, res, deps)
    let upstream
    try { upstream = await deps.connect(target.uuid, target.port) } catch { return parked(req, res, deps, 502) }
    upstream.on('error', () => res.destroy())
    const out = http.request({
      createConnection: () => upstream, method: req.method, path: req.url, headers: forwardHeaders(req, hostOf(req))
    }, (back) => {
      const headers = {}
      for (const [k, v] of Object.entries(back.headers)) if (!HOP.has(k)) headers[k] = v
      res.writeHead(back.statusCode, back.statusMessage, headers)
      back.pipe(res)
    })
    out.setTimeout(120_000, () => out.destroy())
    out.on('error', () => { if (!res.headersSent) parked(req, res, deps, 502); else res.destroy() })
    res.on('close', () => out.destroy())
    req.pipe(out)
  })

  // websockets and other upgrades: replay the request head, then pipe raw bytes
  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    const target = resolve(req, deps)
    if (!target) return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    let upstream
    try { upstream = await deps.connect(target.uuid, target.port) } catch { return socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n') }
    upstream.on('error', () => socket.destroy())
    const lines = [`${req.method} ${req.url} HTTP/1.1`]
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
    lines.push('X-Forwarded-Proto: https', `X-Forwarded-Host: ${hostOf(req)}`, '', '')
    upstream.write(lines.join('\r\n'))
    if (head && head.length) upstream.write(head)
    socket.pipe(upstream)
    upstream.pipe(socket)
    socket.on('close', () => upstream.destroy())
    upstream.on('close', () => socket.destroy())
  })
  return server
}

function start (port = EDGE_PORT) {
  const server = createServer()
  server.on('error', (err) => console.error('Edge proxy:', err.message))
  server.listen(port, '127.0.0.1')
  return server
}

module.exports = { labelUnder, resolve, createServer, start }
