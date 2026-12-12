'use strict'

const net = require('net')
const { WEB_PORT_OFFSET, SNI_ROUTER_PORT } = require('./constants')

// Routes <name>.<sitesDomain> to port 443 of the lab that owns <name>, and
// hostnames under customers' own domains to where their address says.
//
// nginx (stream + ssl_preread) hands every connection for a lab subdomain to
// this listener untouched. We read just enough of the TLS ClientHello to learn
// the requested hostname (SNI), find the lab, and pipe the raw bytes to the
// lab's published 443. The lab terminates its own TLS, so nothing here ever
// sees decrypted traffic and no wildcard certificate is needed on the host.

const MAX_HELLO = 16 * 1024
const HELLO_TIMEOUT_MS = 5000

// Extracts the server_name from a TLS ClientHello record. Returns the
// hostname, null when the hello has no SNI, or undefined when more bytes are
// needed. Anything malformed is null (the caller drops the connection).
function parseSni (buf) {
  if (buf.length < 5) return undefined
  if (buf[0] !== 0x16) return null // not a TLS handshake record
  const recLen = buf.readUInt16BE(3)
  if (buf.length < 5 + recLen) return buf.length >= MAX_HELLO ? null : undefined
  let p = 5
  if (buf[p] !== 0x01) return null // not a ClientHello
  p += 4 // handshake type + 3 length bytes
  p += 2 + 32 // version + random
  if (p + 1 > buf.length) return null
  p += 1 + buf[p] // session id
  if (p + 2 > buf.length) return null
  p += 2 + buf.readUInt16BE(p) // cipher suites
  if (p + 1 > buf.length) return null
  p += 1 + buf[p] // compression methods
  if (p + 2 > buf.length) return null
  const extEnd = Math.min(p + 2 + buf.readUInt16BE(p), buf.length)
  p += 2
  while (p + 4 <= extEnd) {
    const type = buf.readUInt16BE(p)
    const len = buf.readUInt16BE(p + 2)
    p += 4
    if (type === 0 && p + 5 <= buf.length) { // server_name
      const nameLen = buf.readUInt16BE(p + 3)
      if (buf[p + 2] !== 0 || p + 5 + nameLen > buf.length) return null
      return buf.toString('ascii', p + 5, p + 5 + nameLen).toLowerCase()
    }
    p += len
  }
  return null
}

// nginx sends a one-line PROXY protocol header first (so the panel keeps real
// client IPs). Splits it off the front of `buf`: { line, rest }, where `line`
// is empty when there is none. Returns undefined while the line is incomplete.
function splitProxyLine (buf) {
  if (buf.length < 6 || buf.toString('ascii', 0, 6) !== 'PROXY ') return { line: Buffer.alloc(0), rest: buf }
  const end = buf.indexOf(Buffer.from([13, 10]))
  if (end === -1) return buf.length > 120 ? { line: Buffer.alloc(0), rest: Buffer.alloc(0) } : undefined
  return { line: buf.subarray(0, end + 2), rest: buf.subarray(end + 2) }
}

function stripProxyLine (buf) {
  const split = splitProxyLine(buf)
  return split && split.rest
}

// "quiet-otter.example.link" under "example.link" -> "quiet-otter"; anything
// deeper or off-domain -> null.
function labelUnder (host, domain) {
  if (!host || !domain) return null
  const suffix = `.${domain}`
  if (!host.endsWith(suffix)) return null
  const label = host.slice(0, -suffix.length)
  return /^[a-z0-9-]+$/.test(label) ? label : null
}

const reachable = (rec) => !!rec && rec.state === 'running' && (!rec.hostId || rec.hostId === 'local')

// A customer's hostname. "managed" goes to Caddy, which holds the certificate
// and needs the PROXY line for the visitor's address; a stopped lab still goes
// there so the visitor gets a page under a valid certificate.
function resolveOwn (host, deps) {
  const entry = deps.custom ? deps.custom(host) : null
  if (!entry) return null
  if (entry.mode === 'managed') return deps.certProxy ? { ...deps.certProxy, proxyLine: true } : null
  return reachable(deps.record(entry.uuid)) ? { relay: { uuid: entry.uuid, port: entry.port } } : null
}

// deps are injectable for tests: { domain(), uuidFor(name), record(uuid) }
function resolveTarget (host, deps) {
  const label = labelUnder(host, deps.domain())
  if (!label) return resolveOwn(host, deps)
  // An extra address: "passthrough" ones are relayed to a port inside the lab
  // (the lab does its own TLS). "managed" ones are not ours to pipe: nginx ends
  // their HTTPS, so they go to the fallback vhost, which hands them to the
  // edge proxy.
  const extra = deps.extra ? deps.extra(label) : null
  if (extra) {
    if (extra.mode !== 'passthrough') return null
    const rec = deps.record(extra.uuid)
    if (!rec || rec.state !== 'running' || (rec.hostId && rec.hostId !== 'local')) return null
    return { relay: { uuid: extra.uuid, port: extra.port } }
  }
  const uuid = deps.uuidFor(label)
  const record = uuid && deps.record(uuid)
  if (!record || record.state !== 'running') return null
  if (record.hostId && record.hostId !== 'local') return null // labs on other hosts are not reachable from here
  const port = record.sshPort + WEB_PORT_OFFSET
  return port > 65535 ? null : { host: '127.0.0.1', port }
}

function defaultDeps () {
  const fallbackPort = Number(process.env.SNI_FALLBACK_PORT || 8443)
  return {
    domain: () => require('../settings').settings.sitesDomain,
    uuidFor: (name) => require('./platform/instance-names').uuidFor(name),
    extra: (name) => require('./platform/subdomains').lookup(name),
    relay: (uuid, port) => require('./lab-net').connect(uuid, port),
    record: (uuid) => require('./persisted-lab-store').findByUuid(uuid),
    custom: (host) => require('../settings').settings.domainRoutingEnabled ? require('./platform/subdomains').lookupHost(host) : null,
    certProxy: { host: '127.0.0.1', port: Number(process.env.CERT_PROXY_PORT || 9444) },
    // Where a connection goes when the lab has nothing to answer it: nginx on
    // loopback, which shows the platform's "deploy your project" page. Off until
    // the wildcard vhost behind it exists (SNI_FALLBACK=on in the app's .env).
    fallback: process.env.SNI_FALLBACK === 'on' ? { host: '127.0.0.1', port: fallbackPort } : null
  }
}

const UPSTREAM_FIRST_BYTE_MS = 4000

// Which page a connection gets is decided once, when it opens, and a CDN keeps
// connections open and reuses them. One that was sent to the fallback page
// while a server was off would show that page long after the server is back,
// so it is closed after a short life and the next one is decided afresh.
const FALLBACK_MAX_MS = 5000

// A managed address always arrives through the fallback vhost, where the edge
// proxy decides each request, so its connections are left alone.
function isManaged (host, deps) {
  const label = host && labelUnder(host, deps.domain())
  const extra = label && deps.extra ? deps.extra(label) : null
  return !!extra && extra.mode === 'managed'
}

function createServer (deps = defaultDeps()) {
  return net.createServer((client) => {
    client.on('error', () => client.destroy())
    let hello = Buffer.alloc(0)
    const timer = setTimeout(() => client.destroy(), HELLO_TIMEOUT_MS)

    const onData = (chunk) => {
      hello = Buffer.concat([hello, chunk])
      const split = splitProxyLine(hello)
      if (split === undefined) return
      const { line, rest: body } = split
      const sni = parseSni(body)
      if (sni === undefined && body.length < MAX_HELLO) return
      client.removeListener('data', onData)
      clearTimeout(timer)
      client.pause()
      let upstream = null
      client.on('close', () => { if (upstream) upstream.destroy() })

      // Hand the untouched hello (and the PROXY line) to the fallback page.
      const toFallback = () => {
        if (!deps.fallback || client.destroyed) return client.destroy()
        if (!isManaged(sni, deps)) {
          const life = setTimeout(() => client.destroy(), deps.fallbackMaxMs || FALLBACK_MAX_MS)
          client.on('close', () => clearTimeout(life))
        }
        const page = net.connect(deps.fallback.port, deps.fallback.host, () => {
          page.write(Buffer.concat([line, body]))
          client.pipe(page)
          page.pipe(client)
          client.resume()
        })
        page.on('error', () => client.destroy())
        page.on('close', () => client.destroy())
        client.on('close', () => page.destroy())
      }

      const target = sni ? resolveTarget(sni, deps) : null
      if (!target) return toFallback()

      // Send the hello, but only start relaying once the lab actually answers.
      // A lab with nothing on 443 refuses or resets before sending a byte; then
      // the same hello goes to the fallback page instead.
      let settled = false
      let waitTimer = null
      const commit = (first) => {
        settled = true
        clearTimeout(waitTimer)
        if (first) client.write(first)
        client.pipe(upstream)
        upstream.pipe(client)
        client.resume()
      }
      let fellBack = false
      const failed = () => {
        if (fellBack) return // error and close both fire; the visitor is already on the fallback page
        if (settled) return client.destroy()
        settled = true
        fellBack = true
        clearTimeout(waitTimer)
        upstream.destroy()
        toFallback()
      }
      const attach = () => {
        upstream.once('data', (first) => { if (!settled) commit(first) })
        upstream.on('error', failed)
        upstream.on('close', failed)
      }
      const sendHello = () => {
        upstream.write(target.proxyLine ? Buffer.concat([line, body]) : body)
        waitTimer = setTimeout(() => { if (!settled) commit() }, UPSTREAM_FIRST_BYTE_MS)
      }
      if (target.relay) {
        deps.relay(target.relay.uuid, target.relay.port).then((s) => {
          if (client.destroyed) return s.destroy()
          upstream = s
          attach()
          sendHello()
        }, () => { settled = true; fellBack = true; toFallback() })
      } else {
        upstream = net.connect(target.port, target.host, sendHello)
        attach()
      }
    }
    client.on('data', onData)
    client.on('close', () => clearTimeout(timer))
  })
}

function start (port = SNI_ROUTER_PORT) {
  const server = createServer()
  server.on('error', (err) => console.error('SNI router:', err.message))
  server.listen(port, '127.0.0.1')
  return server
}

module.exports = { splitProxyLine, stripProxyLine, parseSni, labelUnder, resolveTarget, createServer, start }
