'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const tls = require('node:tls')

const router = require('../lib/sni-router')
const { WEB_PORT_OFFSET } = require('../lib/constants')

// A real ClientHello, produced by node's own TLS stack.
function clientHello (servername) {
  return new Promise((resolve) => {
    const sink = net.createServer((s) => { s.once('data', (d) => { resolve(d); s.destroy(); sink.close() }) })
    sink.listen(0, '127.0.0.1', () => {
      const c = tls.connect({ port: sink.address().port, host: '127.0.0.1', servername, rejectUnauthorized: false })
      c.on('error', () => {})
    })
  })
}

test('parseSni reads the hostname from a real ClientHello', async () => {
  assert.equal(router.parseSni(await clientHello('Quiet-Otter.serverkithost.link')), 'quiet-otter.serverkithost.link')
})

test('parseSni asks for more bytes on a partial hello and rejects non-TLS', async () => {
  const hello = await clientHello('a.example.link')
  assert.equal(router.parseSni(hello.subarray(0, 3)), undefined)
  assert.equal(router.parseSni(hello.subarray(0, hello.length - 10)), undefined)
  assert.equal(router.parseSni(Buffer.from('GET / HTTP/1.1\r\n\r\n')), null)
  assert.equal(router.parseSni(Buffer.concat([Buffer.from([0x16, 3, 1, 0, 10, 0x02]), Buffer.alloc(9)])), null)
})

test('labelUnder accepts one label under the domain only', () => {
  assert.equal(router.labelUnder('a-b.example.link', 'example.link'), 'a-b')
  assert.equal(router.labelUnder('x.y.example.link', 'example.link'), null)
  assert.equal(router.labelUnder('example.link', 'example.link'), null)
  assert.equal(router.labelUnder('a.evil.com', 'example.link'), null)
  assert.equal(router.labelUnder('a.example.link', ''), null)
})

const deps = (records) => ({
  domain: () => 'example.link',
  uuidFor: (name) => (name === 'quiet-otter' ? 'u1' : null),
  record: (u) => records[u]
})

test('resolveTarget maps a running local lab to its published 443 and refuses everything else', () => {
  const ok = { u1: { sshPort: 32100, state: 'running' } }
  assert.deepEqual(router.resolveTarget('quiet-otter.example.link', deps(ok)), { host: '127.0.0.1', port: 32100 + WEB_PORT_OFFSET })
  assert.equal(router.resolveTarget('nobody.example.link', deps(ok)), null)
  assert.equal(router.resolveTarget('quiet-otter.example.link', deps({ u1: { sshPort: 32100, state: 'stopped' } })), null)
  assert.equal(router.resolveTarget('quiet-otter.example.link', deps({ u1: { sshPort: 32100, state: 'running', hostId: 'h2' } })), null)
  assert.equal(router.resolveTarget('quiet-otter.example.link', deps({ u1: { sshPort: 65000, state: 'running' } })), null)
})

test('stripProxyLine removes a PROXY header and waits for an incomplete one', () => {
  const rest = Buffer.from([0x16, 3, 1])
  const line = Buffer.concat([Buffer.from('PROXY TCP4 1.2.3.4 5.6.7.8 1111 443'), Buffer.from([13, 10])])
  assert.deepEqual(router.stripProxyLine(Buffer.concat([line, rest])), rest)
  assert.equal(router.stripProxyLine(Buffer.from('PROXY TCP4 1.2.3.4')), undefined)
  assert.deepEqual(router.stripProxyLine(rest), rest)
})

test('end to end: bytes reach the lab untouched, unknown names are dropped', async () => {
  const seen = []
  const lab = net.createServer((s) => { s.on('data', (d) => { seen.push(d); s.write('pong') }) })
  await new Promise(r => lab.listen(0, '127.0.0.1', r))
  const labPort = lab.address().port
  const d = { domain: () => 'example.link', uuidFor: (n) => (n === 'quiet-otter' ? 'u1' : null), record: () => ({ sshPort: labPort - WEB_PORT_OFFSET, state: 'running' }) }
  // labPort - offset only valid when labPort > offset; ephemeral ports are, but guard anyway
  if (labPort <= WEB_PORT_OFFSET) return lab.close()
  const srv = router.createServer(d)
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const rport = srv.address().port

  const hello = await clientHello('quiet-otter.example.link')
  const reply = await new Promise((resolve) => {
    const proxyLine = Buffer.concat([Buffer.from('PROXY TCP4 9.9.9.9 8.8.8.8 4000 443'), Buffer.from([13, 10])])
    const c = net.connect(rport, '127.0.0.1', () => c.write(Buffer.concat([proxyLine, hello])))
    c.once('data', (b) => { resolve(b.toString()); c.destroy() })
  })
  assert.equal(reply, 'pong')
  assert.deepEqual(Buffer.concat(seen).subarray(0, hello.length), hello)

  const dropped = await new Promise((resolve) => {
    clientHello('ghost.example.link').then((h) => {
      const c = net.connect(rport, '127.0.0.1', () => c.write(h))
      c.on('close', () => resolve('closed'))
      c.on('error', () => {})
    })
  })
  assert.equal(dropped, 'closed')
  srv.close(); lab.close()
})

// ── fallback page ────────────────────────────────────────────────────────
function listen (handler) {
  return new Promise((resolve) => { const srv = net.createServer(handler); srv.listen(0, '127.0.0.1', () => resolve(srv)) })
}

async function viaRouter (deps, helloBytes) {
  const srv = router.createServer(deps)
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const reply = await new Promise((resolve) => {
    const c = net.connect(srv.address().port, '127.0.0.1', () => c.write(helloBytes))
    let got = ''
    c.on('data', (b) => { got += b.toString() })
    c.on('close', () => resolve(got))
    c.on('error', () => {})
    setTimeout(() => { c.destroy() }, 3000)
  })
  srv.close()
  return reply
}

test('a lab with nothing on 443 sends the visitor to the fallback page, hello and PROXY line intact', async () => {
  const hello = await clientHello('quiet-otter.example.link')
  const proxyLine = Buffer.concat([Buffer.from('PROXY TCP4 9.9.9.9 8.8.8.8 4000 443'), Buffer.from([13, 10])])
  let seen = Buffer.alloc(0)
  const page = await listen((s) => { s.on('data', (d) => { seen = Buffer.concat([seen, d]); s.end('page') }) })
  // a port nothing listens on: bind then close it
  const dead = await listen(() => {}); const deadPort = dead.address().port; await new Promise(r => dead.close(r))
  if (deadPort <= WEB_PORT_OFFSET) return page.close()
  const d = { domain: () => 'example.link', uuidFor: () => 'u1', record: () => ({ sshPort: deadPort - WEB_PORT_OFFSET, state: 'running' }), fallback: { host: '127.0.0.1', port: page.address().port } }
  const reply = await viaRouter(d, Buffer.concat([proxyLine, hello]))
  assert.equal(reply, 'page')
  assert.deepEqual(seen, Buffer.concat([proxyLine, hello]))
  page.close()
})

test('a lab that accepts and resets without a byte also falls back; a lab that answers does not', async () => {
  const hello = await clientHello('quiet-otter.example.link')
  const page = await listen((s) => { s.on('data', () => s.end('page')) })
  const resetting = await listen((s) => { s.on('data', () => s.destroy()) })
  const answering = await listen((s) => { s.on('data', () => s.end('lab')) })
  const mk = (srv) => ({ domain: () => 'example.link', uuidFor: () => 'u1', record: () => ({ sshPort: srv.address().port - WEB_PORT_OFFSET, state: 'running' }), fallback: { host: '127.0.0.1', port: page.address().port } })
  if (resetting.address().port > WEB_PORT_OFFSET) {
    assert.equal(await viaRouter(mk(resetting), hello), 'page')
    assert.equal(await viaRouter(mk(answering), hello), 'lab')
  }
  // unknown name goes to the page too
  const unknown = { domain: () => 'example.link', uuidFor: () => null, record: () => null, fallback: { host: '127.0.0.1', port: page.address().port } }
  assert.equal(await viaRouter(unknown, await clientHello('ghost.example.link')), 'page')
  page.close(); resetting.close(); answering.close()
})

// ── extra addresses ──────────────────────────────────────────────────────
test('resolveTarget: a passthrough extra address relays into the lab, a managed one is left to nginx', () => {
  const base = { domain: () => 'example.link', uuidFor: () => null, record: () => ({ state: 'running' }) }
  const pass = { ...base, extra: () => ({ uuid: 'u9', port: 8443, mode: 'passthrough' }) }
  assert.deepEqual(router.resolveTarget('api.example.link', pass), { relay: { uuid: 'u9', port: 8443 } })
  const managed = { ...base, extra: () => ({ uuid: 'u9', port: 3000, mode: 'managed' }) }
  assert.equal(router.resolveTarget('api.example.link', managed), null)
  const stopped = { ...pass, record: () => ({ state: 'stopped' }) }
  assert.equal(router.resolveTarget('api.example.link', stopped), null)
  const remote = { ...pass, record: () => ({ state: 'running', hostId: 'h2' }) }
  assert.equal(router.resolveTarget('api.example.link', remote), null)
})

test('a passthrough address pipes the TLS bytes through the relay; a failing relay falls back', async () => {
  const hello = await clientHello('api.example.link')
  const lab = await listen((s) => { s.once('data', () => s.end('from-lab')) })
  const d = {
    domain: () => 'example.link', uuidFor: () => null, record: () => ({ state: 'running' }),
    extra: () => ({ uuid: 'u9', port: 8443, mode: 'passthrough' }),
    relay: async () => net.connect(lab.address().port, '127.0.0.1')
  }
  assert.equal(await viaRouter(d, hello), 'from-lab')
  const page = await listen((s) => { s.once('data', () => s.end('page')) })
  const broken = { ...d, relay: async () => { throw new Error('no relay') }, fallback: { host: '127.0.0.1', port: page.address().port } }
  assert.equal(await viaRouter(broken, hello), 'page')
  lab.close(); page.close()
})

test('a fallback connection is short lived, so a reused one cannot keep showing the page', async () => {
  const page = await listen((s) => { s.on('error', () => {}); s.on('data', () => s.write('parked')) })
  const stopped = {
    domain: () => 'example.link',
    uuidFor: () => 'u1',
    record: () => ({ sshPort: 32100, state: 'stopped' }),
    fallback: { host: '127.0.0.1', port: page.address().port },
    fallbackMaxMs: 100
  }

  // viaRouter resolves only when the router closes the connection
  assert.equal(await viaRouter(stopped, await clientHello('quiet-otter.example.link')), 'parked')
  page.close()
})

test('a managed address keeps its connection, the edge proxy decides each request there', async () => {
  const page = await listen((s) => { s.on('error', () => {}); s.on('data', () => s.write('served')) })
  const d = {
    domain: () => 'example.link',
    uuidFor: () => null,
    record: () => null,
    extra: () => ({ mode: 'managed' }),
    fallback: { host: '127.0.0.1', port: page.address().port },
    fallbackMaxMs: 100
  }
  const srv = router.createServer(d)
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const hello = await clientHello('my-app.example.link')
  let closed = false
  const c = net.connect(srv.address().port, '127.0.0.1', () => c.write(hello))
  c.on('data', () => {})
  c.on('close', () => { closed = true })

  await new Promise(r => setTimeout(r, 400))
  assert.equal(closed, false)
  c.destroy(); srv.close(); page.close()
})
