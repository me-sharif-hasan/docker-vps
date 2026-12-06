'use strict'

const net = require('net')
const { WEB_PORT_OFFSET, SNI_ROUTER_PORT } = require('./constants')

// Routes <name>.<sitesDomain> to port 443 of the lab that owns <name>.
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
// client IPs). Drops it from the front of `buf`. Returns the rest, or
// undefined while the line is still incomplete.
function stripProxyLine (buf) {
  if (buf.length < 6 || buf.toString('ascii', 0, 6) !== 'PROXY ') return buf
  const end = buf.indexOf(Buffer.from([13, 10]))
  if (end === -1) return buf.length > 120 ? Buffer.alloc(0) : undefined
  return buf.subarray(end + 2)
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

// deps are injectable for tests: { domain(), uuidFor(name), record(uuid) }
function resolveTarget (host, deps) {
  const label = labelUnder(host, deps.domain())
  if (!label) return null
  const uuid = deps.uuidFor(label)
  const record = uuid && deps.record(uuid)
  if (!record || record.state !== 'running') return null
  if (record.hostId && record.hostId !== 'local') return null // labs on other hosts are not reachable from here
  const port = record.sshPort + WEB_PORT_OFFSET
  return port > 65535 ? null : { host: '127.0.0.1', port }
}

function defaultDeps () {
  return {
    domain: () => require('../settings').settings.sitesDomain,
    uuidFor: (name) => require('./platform/instance-names').uuidFor(name),
    record: (uuid) => require('./persisted-lab-store').findByUuid(uuid)
  }
}

function createServer (deps = defaultDeps()) {
  return net.createServer((client) => {
    client.on('error', () => client.destroy())
    let hello = Buffer.alloc(0)
    const timer = setTimeout(() => client.destroy(), HELLO_TIMEOUT_MS)

    const onData = (chunk) => {
      hello = Buffer.concat([hello, chunk])
      const body = stripProxyLine(hello)
      if (body === undefined) return
      const sni = parseSni(body)
      if (sni === undefined && body.length < MAX_HELLO) return
      client.removeListener('data', onData)
      clearTimeout(timer)
      client.pause()
      const target = sni ? resolveTarget(sni, deps) : null
      if (!target) return client.destroy()
      const upstream = net.connect(target.port, target.host, () => {
        upstream.write(body)
        client.pipe(upstream)
        upstream.pipe(client)
        client.resume()
      })
      upstream.setTimeout(0)
      upstream.on('error', () => client.destroy())
      client.on('close', () => upstream.destroy())
      upstream.on('close', () => client.destroy())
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

module.exports = { stripProxyLine, parseSni, labelUnder, resolveTarget, createServer, start }
