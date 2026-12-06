'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const net = require('node:net')
const edge = require('../lib/edge-proxy')

const shut = (...servers) => { for (const s of servers) { s.closeAllConnections && s.closeAllConnections(); s.close() } }
const PAGE = '<h1>Deploy your project</h1>'
function deps (over = {}) {
  return {
    domain: () => 'example.link',
    lookup: (n) => (n === 'blog' ? { name: 'blog', uuid: 'u1', port: 3000, mode: 'managed' } : n === 'tls' ? { name: 'tls', uuid: 'u1', port: 3000, mode: 'passthrough' } : null),
    record: () => ({ uuid: 'u1', state: 'running' }),
    connect: async () => { throw new Error('no lab') },
    page: () => PAGE,
    asset: () => Buffer.from('PNG'),
    ...over
  }
}

async function boot (d) {
  const srv = edge.createServer(d)
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  return { srv, port: srv.address().port }
}

function get (port, host, p = '/', { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ agent: false, port, host: '127.0.0.1', path: p, method, headers: { host, ...headers } }, (res) => {
      let data = ''
      res.on('data', (c) => { data += c })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

test('a managed address is proxied to its port with forwarded headers, method, path and body intact', async () => {
  let seen
  const lab = http.createServer((req, res) => {
    let b = ''; req.on('data', c => { b += c })
    req.on('end', () => { seen = { m: req.method, u: req.url, h: req.headers, b }; res.writeHead(201, { 'X-Lab': 'yes', 'Content-Type': 'text/plain' }); res.end('hello from the lab') })
  })
  await new Promise(r => lab.listen(0, '127.0.0.1', r))
  const { srv, port } = await boot(deps({ connect: async (uuid, p) => { assert.equal(uuid, 'u1'); assert.equal(p, 3000); return net.connect(lab.address().port, '127.0.0.1') } }))
  const r = await get(port, 'blog.example.link', '/a/b?x=1', { method: 'POST', body: 'payload', headers: { 'content-length': '7', 'x-forwarded-for': '1.2.3.4' } })
  assert.equal(r.status, 201)
  assert.equal(r.body, 'hello from the lab')
  assert.equal(r.headers['x-lab'], 'yes')
  assert.deepEqual([seen.m, seen.u, seen.b], ['POST', '/a/b?x=1', 'payload'])
  assert.equal(seen.h.host, 'blog.example.link')
  assert.equal(seen.h['x-forwarded-proto'], 'https')
  assert.equal(seen.h['x-forwarded-for'], '1.2.3.4')
  shut(srv, lab)
})

test('unknown names, passthrough names, stopped labs and other hosts get the parked page', async () => {
  const { srv, port } = await boot(deps())
  for (const host of ['ghost.example.link', 'tls.example.link', 'example.com', 'a.b.example.link']) {
    const r = await get(port, host)
    assert.equal(r.status, 200, host)
    assert.equal(r.body, PAGE, host)
    assert.equal(r.headers['x-robots-tag'], 'noindex')
  }
  shut(srv)
  const stopped = await boot(deps({ record: () => ({ uuid: 'u1', state: 'stopped' }) }))
  assert.equal((await get(stopped.port, 'blog.example.link')).body, PAGE)
  shut(stopped.srv)
  const remote = await boot(deps({ record: () => ({ uuid: 'u1', state: 'running', hostId: 'h2' }) }))
  assert.equal((await get(remote.port, 'blog.example.link')).body, PAGE)
  shut(remote.srv)
})

test('nothing listening on the port answers 502 with the parked page', async () => {
  const { srv, port } = await boot(deps())
  const r = await get(port, 'blog.example.link')
  assert.equal(r.status, 502)
  assert.equal(r.body, PAGE)
  assert.equal(r.headers['retry-after'], '10')
  shut(srv)
})

test('the parked page serves the logo, but a live app owns its own /logo.png', async () => {
  const { srv, port } = await boot(deps())
  const logo = await get(port, 'ghost.example.link', '/logo.png')
  assert.equal(logo.status, 200); assert.equal(logo.headers['content-type'], 'image/png')
  shut(srv)
  const lab = http.createServer((req, res) => res.end('app logo'))
  await new Promise(r => lab.listen(0, '127.0.0.1', r))
  const live = await boot(deps({ connect: async () => net.connect(lab.address().port, '127.0.0.1') }))
  assert.equal((await get(live.port, 'blog.example.link', '/logo.png')).body, 'app logo')
  shut(live.srv, lab)
})

test('websocket upgrades are piped both ways', async () => {
  const labSockets = []
  const lab = http.createServer()
  lab.on('upgrade', (req, socket) => {
    labSockets.push(socket)
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', (d) => socket.write(`echo:${d}`))
  })
  await new Promise(r => lab.listen(0, '127.0.0.1', r))
  const { srv, port } = await boot(deps({ connect: async () => net.connect(lab.address().port, '127.0.0.1') }))
  const got = await new Promise((resolve, reject) => {
    const req = http.request({ agent: false, port, host: '127.0.0.1', path: '/ws', headers: { host: 'blog.example.link', Connection: 'Upgrade', Upgrade: 'websocket' } })
    req.on('upgrade', (res, socket) => {
      socket.write('ping')
      socket.once('data', (d) => { resolve(`${res.statusCode} ${d}`); socket.destroy() })
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(got, '101 echo:ping')
  for (const sk of labSockets) sk.destroy()
  shut(srv, lab)
})
