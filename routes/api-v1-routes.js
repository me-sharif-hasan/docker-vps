'use strict'

const swagger = require('@fastify/swagger')
const swaggerUi = require('@fastify/swagger-ui')
const clients = require('../lib/api/clients')
const policyMod = require('../lib/api/policy')
const usage = require('../lib/api/usage')
const vms = require('../lib/api/vms')
const oauth = require('../lib/api/oauth')
const audit = require('../lib/platform/audit')
const openapi = require('../lib/api/openapi')

// The public, server-to-server API for on-premise clients: /api/v1.
// Documented in OpenAPI (lib/api/openapi.js), served at /api/v1/docs.
// Errors are always { error: { code, message } } (the token endpoint uses the
// OAuth2 shape { error, error_description } as the RFC requires).

const { ApiError } = vms
const credits = (micro) => micro / policyMod.MICRO
const MAX_RANGE_DAYS = 366

module.exports = async function apiV1Routes (app) {
  // OAuth2 sends the token request form-encoded.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (request, body, done) => {
    try { done(null, Object.fromEntries(new URLSearchParams(body))) } catch (err) { done(err) }
  })

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof ApiError) return reply.code(err.status).send({ error: { code: err.code, message: err.message } })
    if (err instanceof oauth.OAuthError) {
      if (err.status === 401 && request.routeOptions.url !== '/api/v1/oauth/token') reply.header('WWW-Authenticate', `Bearer error="${err.error}"`)
      reply.header('Cache-Control', 'no-store')
      return reply.code(err.status).send(request.routeOptions.url === '/api/v1/oauth/token'
        ? { error: err.error, error_description: err.message }
        : { error: { code: err.error, message: err.message } })
    }
    if (err.validation) return reply.code(400).send({ error: { code: 'invalid_request', message: err.message } })
    if (err.statusCode === 429) return reply.code(429).send({ error: { code: 'rate_limited', message: 'Too many requests. Slow down and retry shortly.' } })
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: { code: 'invalid_request', message: err.message } })
    request.log.error(err)
    return reply.code(500).send({ error: { code: 'internal_error', message: 'Something went wrong on our side.' } })
  })

  // ── documentation ────────────────────────────────────────────────────
  await app.register(swagger, { mode: 'static', specification: { document: openapi.build() } })
  await app.register(swaggerUi, { routePrefix: '/api/v1/docs', uiConfig: { docExpansion: 'list', persistAuthorization: true } })
  app.get('/api/v1/openapi.json', async () => openapi.build())

  // ── sign in ──────────────────────────────────────────────────────────
  app.post('/api/v1/oauth/token', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', properties: { grant_type: { type: 'string' }, client_id: { type: 'string', maxLength: 100 }, client_secret: { type: 'string', maxLength: 200 }, scope: { type: 'string', maxLength: 100 } } } }
  }, async (request, reply) => {
    try {
      const t = oauth.issue(request)
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache')
      return { access_token: t.access_token, token_type: t.token_type, expires_in: t.expires_in, scope: t.scope }
    } catch (err) {
      if (err instanceof oauth.OAuthError && err.error === 'invalid_client') {
        audit.record({ actor: { type: 'system', id: 'api-auth' }, action: 'api.auth_failed', meta: { ip: request.ip } })
        if (/^Basic/i.test(request.headers.authorization || '')) reply.header('WWW-Authenticate', 'Basic realm="serverkit-api"')
      }
      throw err
    }
  })

  // ── everything below needs a valid bearer token ──────────────────────
  await app.register(async (secured) => {
    secured.addHook('preHandler', async (request) => {
      const { client, key } = oauth.verify(request.headers.authorization)
      clients.touchKey(key.keyId)
      request.apiClient = client
    })

    const find = (request) => {
      const vm = vms.owned(request.apiClient.clientId, request.params.id)
      if (!vm || vm.status === 'deleted') throw new ApiError(404, 'not_found', 'VM not found.')
      return vm
    }
    const one = (vm) => ({ data: vms.view(vm) })
    const rl = (max) => ({ rateLimit: { max, timeWindow: '1 minute', keyGenerator: (req) => req.headers.authorization || req.ip } })
    const idParam = { type: 'object', properties: { id: { type: 'string', maxLength: 64 } } }

    secured.get('/api/v1/account', { config: rl(120) }, async (request) => {
      const c = request.apiClient
      const p = policyMod.effective(c)
      const live = vms.live(c.clientId)
      return {
        data: {
          name: c.name,
          credits: { balance: credits(c.balanceMicro), runway_seconds: vms.runwaySeconds(c), exhausted_since: c.lapsedAt ? vms.iso(c.lapsedAt) : null },
          vms: { count: live.length, running: live.filter(v => vms.statusOf(v) === 'running').length, max: p.maxVmsPerClient },
          limits: {
            memory_mb: { min: p.minMemoryMb, max: p.maxMemoryMb },
            cpu_cores: { min: p.minCpuCores, max: p.maxCpuCores },
            disk_gb: { min: p.minDiskGb, max: p.maxDiskGb }
          }
        }
      }
    })

    secured.get('/api/v1/pricing/quote', {
      config: rl(120),
      schema: { querystring: { type: 'object', required: ['memory_mb', 'cpu_cores'], properties: { memory_mb: { type: 'number' }, cpu_cores: { type: 'number' }, disk_gb: { type: 'number' } } } }
    }, async (request) => {
      const p = policyMod.effective(request.apiClient)
      const spec = { memoryMb: request.query.memory_mb, cpuCores: request.query.cpu_cores, diskGb: request.query.disk_gb == null ? p.minDiskGb : request.query.disk_gb }
      try { policyMod.checkSpec(p, spec) } catch (err) { throw new ApiError(422, 'invalid_spec', err.message) }
      const q = policyMod.quote(p, spec)
      return { data: { memory_mb: spec.memoryMb, cpu_cores: spec.cpuCores, disk_gb: spec.diskGb, credits_per_second: q.creditsPerSecond, credits_per_hour: q.creditsPerHour, credits_per_day: q.creditsPerHour * 24 } }
    })

    secured.get('/api/v1/credits/ledger', {
      config: rl(60),
      schema: { querystring: { type: 'object', properties: { page: { type: 'integer', minimum: 1, default: 1 }, per_page: { type: 'integer', minimum: 1, maximum: 100, default: 25 } } } }
    }, async (request) => {
      const { page, per_page: perPage } = request.query
      const r = clients.ledgerFor(request.apiClient.clientId, { limit: perPage, offset: (page - 1) * perPage })
      return {
        data: r.items.map(e => ({ id: e.entryId, at: vms.iso(e.at), type: e.type, credits: credits(e.micro), balance_after: credits(e.balanceAfterMicro), note: e.reason })),
        meta: { page, per_page: perPage, total: r.total, total_pages: Math.max(1, Math.ceil(r.total / perPage)) }
      }
    })

    // ── VMs ────────────────────────────────────────────────────────────
    secured.get('/api/v1/vms', {
      config: rl(120),
      schema: { querystring: { type: 'object', properties: { page: { type: 'integer', minimum: 1, default: 1 }, per_page: { type: 'integer', minimum: 1, maximum: 100, default: 25 }, q: { type: 'string', maxLength: 100 }, status: { type: 'string', maxLength: 20 } } } }
    }, async (request) => {
      const { page, per_page: perPage, q, status } = request.query
      const r = vms.list(request.apiClient.clientId, { page, perPage, q, status })
      return { data: r.items, meta: r.meta }
    })

    secured.post('/api/v1/vms', {
      config: rl(20),
      schema: {
        body: {
          type: 'object', required: ['memory_mb', 'cpu_cores'], additionalProperties: false,
          properties: {
            name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$' },
            memory_mb: { type: 'number' }, cpu_cores: { type: 'number' }, disk_gb: { type: 'number' },
            ssh_public_keys: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 4096 } }
          }
        },
        headers: { type: 'object', properties: { 'idempotency-key': { type: 'string', maxLength: 100 } } }
      }
    }, async (request, reply) => {
      const r = vms.provision(request.apiClient, request.body, { ip: request.ip, idempotencyKey: request.headers['idempotency-key'] || null })
      return reply.code(r.replay ? 200 : 202).header('Location', `/api/v1/vms/${r.vm.vmId}`).send(one(r.vm))
    })

    secured.get('/api/v1/vms/:id', { config: rl(300), schema: { params: idParam } }, async (request) => one(find(request)))

    secured.delete('/api/v1/vms/:id', { config: rl(30), schema: { params: idParam } }, async (request, reply) => {
      const vm = vms.remove(request.apiClient, find(request))
      return reply.code(vm.status === 'deleted' ? 200 : 202).send(one(vm))
    })

    for (const action of ['start', 'stop', 'restart']) {
      secured.post(`/api/v1/vms/:id/${action}`, { config: rl(30), schema: { params: idParam } }, async (request, reply) => {
        const vm = vms[action](request.apiClient, find(request))
        return reply.code(202).send(one(vm))
      })
    }

    secured.get('/api/v1/vms/:id/ssh-key', { config: rl(30), schema: { params: idParam } }, async (request, reply) => {
      const access = vms.sshAccess(find(request))
      audit.record({ actor: { type: 'api', id: request.apiClient.clientId }, action: 'api.vm.ssh_key', target: request.params.id })
      reply.header('Cache-Control', 'no-store')
      return { data: access }
    })

    // ── usage ──────────────────────────────────────────────────────────
    secured.get('/api/v1/usage', {
      config: rl(60),
      schema: { querystring: { type: 'object', properties: { from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, vm_id: { type: 'string', maxLength: 64 } } } }
    }, async (request) => {
      const today = usage.dayOf(Date.now())
      const to = request.query.to || today
      const from = request.query.from || usage.dayOf(Date.parse(`${to}T00:00:00Z`) - 29 * 86_400_000)
      const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000
      if (!(span >= 0) || Number.isNaN(span)) throw new ApiError(400, 'invalid_request', 'from must be on or before to.')
      if (span + 1 > MAX_RANGE_DAYS) throw new ApiError(400, 'invalid_request', `Ask for at most ${MAX_RANGE_DAYS} days at a time.`)
      let vmId = null
      if (request.query.vm_id) {
        const vm = vms.owned(request.apiClient.clientId, request.query.vm_id)
        if (!vm) throw new ApiError(404, 'not_found', 'VM not found.')
        vmId = vm.vmId
      }
      const days = usage.daily(request.apiClient.clientId, from, to, vmId)
      const names = Object.fromEntries(vms.allOf(request.apiClient.clientId).map(v => [v.vmId, v.name]))
      return {
        data: {
          from, to, vm_id: vmId,
          total_credits: credits(days.reduce((s, d) => s + d.micro, 0)),
          total_seconds: days.reduce((s, d) => s + d.seconds, 0),
          days: days.map(d => ({ date: d.day, credits: credits(d.micro), seconds: d.seconds, vms: d.vms.map(v => ({ vm_id: v.vmId, name: names[v.vmId] || null, credits: credits(v.micro), seconds: v.seconds })) }))
        }
      }
    })
  })
}
