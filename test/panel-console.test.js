'use strict'

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const Fastify = require('fastify')
const { Server } = require('ssh2')

const { sessions } = require('../lib/session-store')
const panelAuth = require('../lib/panel-auth')
const accounts = require('../lib/platform/accounts')
const audit = require('../lib/platform/audit')
const webConsole = require('../lib/platform/web-console')
const panelRoutes = require('../routes/panel-routes')

const LAB_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const LAB_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const pem = () => crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' }
}).privateKey
const SERVER_KEY = pem()
const LAB_KEY = pem()

// A stand-in for a server's sshd: echoes what is typed, reports window sizes.
function fakeSshd () {
  const seen = { users: [], sizes: [] }
  const server = new Server({ hostKeys: [SERVER_KEY] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method !== 'publickey') return ctx.reject(['publickey'])
      seen.users.push(ctx.username)
      ctx.accept()
    })
    client.on('ready', () => client.on('session', (accept) => {
      const session = accept()
      session.on('pty', (ok, no, info) => { seen.sizes.push([info.cols, info.rows]); ok && ok() })
      session.on('window-change', (ok, no, info) => seen.sizes.push([info.cols, info.rows]))
      session.on('shell', (ok) => {
        const channel = ok()
        channel.write('welcome$ ')
        channel.on('data', (d) => {
          if (String(d) === 'exit\r') { channel.exit(0); return channel.end() }
          channel.write(`got:${d}`)
        })
      })
    }))
    client.on('error', () => {})
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })))
}

async function start (t) {
  const sshd = await fakeSshd()
  sessions.clear()
  accounts._reset()
  sessions.set(LAB_A, { uuid: LAB_A, deviceId: 'con-A', sshPort: sshd.port, createdAt: Date.now(), expiresAt: Date.now() + 600000, privateKey: LAB_KEY })
  sessions.set(LAB_B, { uuid: LAB_B, deviceId: 'con-B', sshPort: sshd.port, createdAt: Date.now(), expiresAt: Date.now() + 600000, privateKey: LAB_KEY })
  const app = Fastify({ forceCloseConnections: true })
  await app.register(panelRoutes)
  const url = await app.listen({ port: 0, host: '127.0.0.1' })
  t.after(async () => { webConsole._reset(); sessions.clear(); await app.close(); sshd.server.close() })

  const signIn = async (deviceId) => {
    const { code } = panelAuth.createPairingCode(deviceId)
    const res = await app.inject({ method: 'POST', url: '/api/panel/signin', payload: { code } })
    assert.equal(res.statusCode, 200, res.body)
    return { authorization: `Bearer ${res.json().data.token}` }
  }
  const call = (headers, method, path, payload) => app.inject({ method, url: path, headers, payload })
  return { app, url, sshd, signIn, call }
}

// Reads the event stream until `done(text, end)` is satisfied.
async function watch (url, headers) {
  const res = await fetch(url, { headers })
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let pending = ''; let text = ''; let end = null
  return {
    res,
    async until (done) {
      while (!done(text, end)) {
        const { value, done: over } = await reader.read()
        if (over) break
        pending += decoder.decode(value, { stream: true })
        const events = pending.split('\n\n'); pending = events.pop()
        for (const event of events) {
          if (!event.startsWith('data: ')) continue
          const message = JSON.parse(event.slice(6))
          if (message.o) text += Buffer.from(message.o, 'base64').toString()
          if (message.end) end = message.end
        }
      }
      return { text, end }
    }
  }
}

test('an owner gets a terminal without handling any key', async (t) => {
  const { url, sshd, signIn, call } = await start(t)
  const me = await signIn('con-A')

  const opened = await call(me, 'POST', `/api/panel/servers/${LAB_A}/console`, { cols: 100, rows: 30 })
  assert.equal(opened.statusCode, 200, opened.body)
  assert.ok(!opened.body.includes('PRIVATE KEY'))
  const id = opened.json().data.consoleId

  const stream = await watch(`${url}/api/panel/console/${id}/stream`, me)
  assert.match(stream.res.headers.get('content-type'), /text\/event-stream/)
  assert.equal(stream.res.headers.get('x-accel-buffering'), 'no')
  assert.match((await stream.until((s) => s.includes('welcome$'))).text, /welcome\$/)

  assert.equal((await call(me, 'POST', `/api/panel/console/${id}/input`, { data: 'ls -la\r' })).statusCode, 200)
  assert.match((await stream.until((s) => s.includes('got:ls -la'))).text, /got:ls -la/)

  await call(me, 'POST', `/api/panel/console/${id}/resize`, { cols: 9999, rows: 40 })
  await call(me, 'POST', `/api/panel/console/${id}/input`, { data: 'x' })
  await stream.until((s) => s.includes('got:x'))
  assert.deepEqual(sshd.seen.sizes, [[100, 30], [500, 40]])
  assert.deepEqual([...new Set(sshd.seen.users)], ['labuser'])

  await call(me, 'POST', `/api/panel/console/${id}/input`, { data: 'exit\r' })
  assert.equal((await stream.until((s, end) => end)).end, 'The session ended.')
  assert.equal((await call(me, 'POST', `/api/panel/console/${id}/input`, { data: 'x' })).statusCode, 404)

  const account = accounts.ensureForDevice('con-A')
  const actions = audit.forAccount(account.accountId).map((e) => e.action)
  assert.ok(actions.includes('console.open') && actions.includes('console.close'), String(actions))
})

test('nobody else can open or read my console, and signing out closes it', async (t) => {
  const { url, signIn, call } = await start(t)
  const me = await signIn('con-A')
  const other = await signIn('con-B')
  const mySecondBrowser = await signIn('con-A')

  assert.equal((await call({}, 'POST', `/api/panel/servers/${LAB_A}/console`, {})).statusCode, 401)
  assert.equal((await call(other, 'POST', `/api/panel/servers/${LAB_A}/console`, {})).statusCode, 404)

  const id = (await call(me, 'POST', `/api/panel/servers/${LAB_A}/console`, {})).json().data.consoleId
  for (const intruder of [other, mySecondBrowser]) {
    assert.equal((await call(intruder, 'GET', `/api/panel/console/${id}/stream`)).statusCode, 404)
    assert.equal((await call(intruder, 'POST', `/api/panel/console/${id}/input`, { data: 'x' })).statusCode, 404)
    assert.equal((await call(intruder, 'DELETE', `/api/panel/console/${id}`)).statusCode, 404)
  }

  const stream = await watch(`${url}/api/panel/console/${id}/stream`, me)
  await call(me, 'POST', '/api/panel/signout')
  assert.equal((await stream.until((s, end) => end)).end, 'You signed out.')
})

test('consoles are limited, idle ones close, and a gone server closes them', async (t) => {
  const { signIn, call } = await start(t)
  const me = await signIn('con-A')
  const open = () => call(me, 'POST', `/api/panel/servers/${LAB_A}/console`, {})
  const ids = []
  for (let i = 0; i < webConsole.LIMITS.perAccount; i++) ids.push((await open()).json().data.consoleId)
  const full = await open()
  assert.equal(full.statusCode, 503)
  assert.match(full.json().error, /already have 3/)

  assert.equal((await call(me, 'DELETE', `/api/panel/console/${ids[0]}`)).statusCode, 200)
  assert.equal((await open()).statusCode, 200)

  webConsole.sweep(Date.now() + webConsole.LIMITS.unattachedMs + 1000) // nobody is reading them
  assert.equal((await call(me, 'DELETE', `/api/panel/console/${ids[1]}`)).statusCode, 404)

  const last = (await open()).json().data.consoleId
  sessions.delete(LAB_A)
  webConsole.sweep()
  assert.equal((await call(me, 'POST', `/api/panel/console/${last}/input`, { data: 'x' })).statusCode, 404)
})

test('a server that does not answer gives a plain message', async (t) => {
  const { signIn, call } = await start(t)
  const me = await signIn('con-A')
  sessions.get(LAB_A).sshPort = 1
  const res = await call(me, 'POST', `/api/panel/servers/${LAB_A}/console`, {})
  assert.equal(res.statusCode, 503)
  assert.match(res.json().error, /could not connect/)
})

test('an extra host is reached through its own pinned SSH login', () => {
  const args = webConsole.tunnelArgs({ sshKeyPath: '/k', knownHostsFile: '/h', sshUser: 'skadmin', address: '198.51.100.7' }, 32005)
  assert.ok(args.includes('StrictHostKeyChecking=yes'))
  assert.ok(!args.includes('ClearAllForwardings=yes'))
  assert.deepEqual(args.slice(-3), ['-W', '127.0.0.1:32005', 'skadmin@198.51.100.7'])
})
