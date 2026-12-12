'use strict'

// Disaster recovery: download everything needed to rebuild this service
// somewhere else, and load it back there. Owner only.

const crypto = require('crypto')
const path = require('path')
const zlib = require('zlib')
const { PassThrough, Readable } = require('stream')
const { spawn } = require('child_process')

const { requireRole } = require('../lib/platform/admin-guard')
const audit = require('../lib/platform/audit')
const accounts = require('../lib/platform/accounts')
const persistedStore = require('../lib/persisted-lab-store')
const lifecycle = require('../lib/persisted-lab-lifecycle')
const { freeze } = require('../lib/json-store')
const { writeArchive, readArchive, checkPassphrase } = require('../lib/dr/archive')
const platform = require('../lib/dr/platform')
const nightly = require('../lib/dr/nightly')
const servers = require('../lib/dr/servers')

const IDLE_MS = 20 * 60 * 1000
const MAX_PLATFORM_BYTES = 200 * 1024 * 1024

module.exports = async function drRoutes (app, options) {
  const restart = options.restart || (() => process.exit(0))
  const ok = (data) => ({ success: true, data })
  const bad = (reply, err, code = 400) => reply.code(code).send({ success: false, error: err.message || String(err) })
  const note = (request, action, target = null, meta = {}) => audit.record({ actor: { type: 'admin', id: request.admin.username }, action: `admin.${action}`, target, meta })
  // Pieces of an upload arrive far faster than the usual request limit.
  const owner = { preHandler: requireRole('owner'), config: { rateLimit: false } }

  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 16 * 1024 * 1024 }, (_req, body, done) => done(null, body))

  app.get('/api/admin/dr/servers', owner, async () => ok({ servers: servers.list() }))

  // Headers go out at once and the file follows, so nothing is held here.
  function download (reply, filename, stream) {
    reply.hijack()
    reply.raw.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
      // Or nginx would spool a whole disk into a temp file on this machine.
      'X-Accel-Buffering': 'no'
    })
    return stream
  }

  app.post('/api/admin/dr/export/platform', owner, async (request, reply) => {
    let passphrase
    try { passphrase = checkPassphrase(request.body?.passphrase) } catch (err) { return bad(reply, err) }
    const files = platform.collect()
    note(request, 'dr.export_platform')
    const sink = download(reply, `serverkit-platform-${new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}.skdr`, reply.raw)
    writeArchive(passphrase, { kind: 'platform', exportedAt: Date.now() }, Readable.from([Buffer.from(JSON.stringify({ files }))]), sink)
      .catch(err => request.log.error(`Platform export failed: ${err.message}`))
  })

  app.post('/api/admin/dr/export/server/:uuid', owner, async (request, reply) => {
    let passphrase
    try { passphrase = checkPassphrase(request.body?.passphrase) } catch (err) { return bad(reply, err) }
    const { uuid } = request.params
    let opened
    let release
    try {
      // Held until the download ends, so nothing changes the disk under it.
      await new Promise((resolve, reject) => {
        lifecycle.withServerLock(uuid, () => new Promise(done => { release = done; resolve() })).catch(reject)
      })
      opened = await servers.openExport(uuid)
    } catch (err) {
      release?.()
      return bad(reply, err, /not found/i.test(err.message) ? 404 : 400)
    }
    note(request, 'dr.export_server', uuid)
    download(reply, opened.filename, reply.raw)
    writeArchive(passphrase, opened.meta, opened.source, reply.raw)
      // A broken connection rather than a tidy end: the browser must see failure.
      .catch(err => { request.log.error(`Server export ${uuid} failed: ${err.message}`); reply.raw.destroy() })
      .finally(release)
  })

  app.get('/api/admin/dr/export/source', owner, async (request, reply) => {
    note(request, 'dr.export_source')
    const git = spawn('git', ['archive', '--format=tar.gz', 'HEAD'], { cwd: path.join(__dirname, '..') })
    download(reply, `serverkit-source-${new Date().toISOString().slice(0, 10)}.tar.gz`, git.stdout)
    git.stdout.pipe(reply.raw, { end: false })
    git.on('error', () => reply.raw.destroy())
    git.on('close', code => code === 0 ? reply.raw.end() : reply.raw.destroy())
  })

  // ── nightly cloud copy of the platform data ─────────────────────────
  app.get('/api/admin/dr/nightly', owner, async () => ok(nightly.status()))
  app.post('/api/admin/dr/nightly', owner, async (request, reply) => {
    const { passphrase, off } = request.body || {}
    try {
      if (off === true) {
        nightly.turnOff()
        note(request, 'dr.nightly_off')
      } else {
        if (passphrase) nightly.turnOn(passphrase)
        // At once, so a wrong storage setting is seen now and not tomorrow.
        await nightly.run()
        note(request, 'dr.nightly_run')
      }
      return ok(nightly.status())
    } catch (err) { return bad(reply, err) }
  })

  // ── restore ──────────────────────────────────────────────────────────
  const uploads = new Map()

  async function consume (session, passphrase, { replace }, request) {
    const { meta, payload } = await readArchive(passphrase, session.input)
    session.kind = meta.kind

    if (meta.kind === 'server') {
      const result = await servers.restore(meta, payload, { replace })
      note(request, 'dr.restore_server', result.uuid)
      return result
    }
    if (meta.kind !== 'platform') throw new Error('This file is not a recovery backup')

    const chunks = []
    let size = 0
    for await (const chunk of payload) {
      size += chunk.length
      if (size > MAX_PLATFORM_BYTES) throw new Error('This platform backup is too large')
      chunks.push(chunk)
    }
    const { files } = JSON.parse(Buffer.concat(chunks))

    if ((persistedStore.all().length || accounts.all().length) && !replace) {
      throw new Error('This system already has users or servers. Tick "replace" to overwrite them.')
    }

    const here = new Set()
    const saved = files['root/persisted-labs.json']
    for (const record of saved ? Object.values(JSON.parse(Buffer.from(saved, 'base64'))) : []) {
      try { if (await servers.containerStateOf(record) !== 'missing') here.add(record.uuid) } catch { /* treated as missing */ }
    }

    note(request, 'dr.restore_platform', null, { exportedAt: meta.exportedAt })
    freeze()
    let result
    try {
      result = platform.apply(files, { hasDisk: uuid => here.has(uuid) })
    } catch (err) {
      freeze(false)
      throw err
    }
    session.restartSoon = true
    return { files: result.files, previousKeptIn: result.previousKeptIn, restarting: true }
  }

  app.post('/api/admin/dr/restore', owner, async (request, reply) => {
    let passphrase
    try { passphrase = checkPassphrase(request.body?.passphrase) } catch (err) { return bad(reply, err) }
    for (const [id, s] of uploads) {
      if (Date.now() - s.touched > IDLE_MS) { s.input.destroy(new Error('The upload stopped')); uploads.delete(id) }
    }
    const id = crypto.randomUUID()
    const session = { input: new PassThrough(), next: 0, state: 'receiving', touched: Date.now() }
    uploads.set(id, session)
    consume(session, passphrase, { replace: request.body.replace === true }, request)
      .then(result => { session.state = 'done'; session.result = result })
      .catch(err => {
        request.log.error(`Restore failed: ${err.message}`)
        session.state = 'failed'
        session.error = err.message
        session.input.destroy()
      })
      .finally(() => { if (session.restartSoon) setTimeout(restart, 4000) })
    return ok({ sessionId: id })
  })

  const sessionOf = (request) => {
    const s = uploads.get(request.params.id)
    if (s) s.touched = Date.now()
    return s
  }

  app.put('/api/admin/dr/restore/:id/chunk', owner, async (request, reply) => {
    const s = sessionOf(request)
    if (!s) return bad(reply, new Error('This upload is no longer open. Start again.'), 404)
    if (s.state === 'failed') return bad(reply, new Error(s.error), 409)
    const seq = Number(request.query.seq)
    if (seq < s.next) return ok({ next: s.next }) // a retry of a piece that arrived
    if (seq !== s.next || s.writing) return bad(reply, new Error('A piece of the file is out of order'), 409)
    s.writing = true
    try {
      if (!s.input.write(request.body)) {
        await new Promise(resolve => {
          const go = () => { s.input.off('drain', go); s.input.off('close', go); resolve() }
          s.input.on('drain', go)
          s.input.on('close', go)
        })
      }
      if (s.state === 'failed') return bad(reply, new Error(s.error), 409)
      s.next++
      return ok({ next: s.next })
    } finally { s.writing = false }
  })

  app.post('/api/admin/dr/restore/:id/finish', owner, async (request, reply) => {
    const s = sessionOf(request)
    if (!s) return bad(reply, new Error('This upload is no longer open. Start again.'), 404)
    if (s.state === 'receiving') { s.state = 'working'; s.input.end() }
    return ok({ state: s.state })
  })

  app.get('/api/admin/dr/restore/:id', owner, async (request, reply) => {
    const s = sessionOf(request)
    if (!s) return bad(reply, new Error('This upload is no longer open.'), 404)
    return ok({ state: s.state, result: s.result || null, error: s.error || null })
  })

  app.post('/api/admin/dr/release/:uuid', owner, async (request, reply) => {
    try {
      servers.release(request.params.uuid)
      note(request, 'dr.release', request.params.uuid)
      return ok({ released: true })
    } catch (err) { return bad(reply, err, 404) }
  })
}
