'use strict'

// The API contract, written by hand so it can say things route schemas cannot
// (credits, billing rules, asynchronous states). test/api-v1.test.js fails if
// a route exists that this document does not describe, or the other way round.

const ref = (name) => ({ $ref: `#/components/schemas/${name}` })
const json = (schema, description) => ({ description, content: { 'application/json': { schema } } })
const err = (description) => json(ref('Error'), description)
const secured = [{ OAuth2: ['vms'] }]
const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' }, description: 'The VM id returned when it was created.' }
const common = {
  401: err('Missing, expired or revoked access token.'),
  429: err('Rate limit exceeded.')
}
const vmResponse = (description, code = '200') => ({ [code]: json({ type: 'object', properties: { data: ref('Vm') } }, description) })
const page = (name) => ({ type: 'object', properties: { data: { type: 'array', items: ref(name) }, meta: ref('PageMeta') } })

const DESCRIPTION = `
Provision and manage virtual machines on demand. Server to server, authenticated with OAuth 2.0 (client credentials).

## Getting started
1. Ask your account manager for an API key. You receive a **client_id** and a **client_secret**. The secret is shown once.
2. Exchange them for an access token: \`POST /api/v1/oauth/token\` with \`grant_type=client_credentials\`. Tokens last one hour. Request a new one when you get a 401.
3. Send \`Authorization: Bearer <access_token>\` on every other call.

## Credits and billing
* Your account holds **credits**. One credit is an agreed amount of money; your account manager adds credits to your balance.
* A VM is charged **per second**, from the moment you ask for it to be created or started until it is stopped or deleted. A stopped VM keeps its disk and is not charged for compute.
* **A VM that is down is not billed.** If a VM stops answering its status becomes \`unavailable\`, billing pauses, and we try to bring it back automatically. You can also restart or stop it. Billing resumes, at the same price, when it is running again.
* The price per second depends on the VM's vCPU, memory and disk. Ask \`GET /api/v1/pricing/quote\` before you create one. A VM keeps the price it was started at until it is stopped; prices changed meanwhile apply the next time it starts.
* Every VM shows \`price_per_hour\`, \`credits_used\` and \`runtime_seconds\`. \`GET /api/v1/usage\` gives credits used per day.
* **Out of credits:** running VMs are stopped (their data is saved) and kept for a grace period before they are deleted, just as a lapsed subscription is. New VMs cannot be created and stopped ones cannot be started: you get \`402 insufficient_credits\`. Credits added during the grace period let you start them again.

## Asynchronous operations
Creating, starting, stopping, restarting and deleting a VM answer \`202 Accepted\` at once and finish in the background. Poll \`GET /api/v1/vms/{id}\` until \`status\` is no longer \`provisioning\`, \`starting\`, \`stopping\`, \`restarting\` or \`deleting\`. A failed start or create is not charged.

## Conventions
* Lists are paginated: \`page\` (from 1) and \`per_page\` (up to 100). The response has \`meta.total\` and \`meta.total_pages\`.
* Errors look like \`{ "error": { "code": "...", "message": "..." } }\`. The token endpoint uses the OAuth 2.0 form \`{ "error", "error_description" }\`.
* \`POST /api/v1/vms\` accepts an \`Idempotency-Key\` header: repeating a request with the same key returns the VM that was already created instead of making a second one.
* Times are ISO 8601 in UTC. Days in usage are UTC days.
`.trim()

function build () {
  return {
    openapi: '3.0.3',
    info: { title: 'ServerKit On-Demand VM API', version: '1.0.0', description: DESCRIPTION },
    servers: [{ url: '/' }],
    tags: [
      { name: 'Authentication' }, { name: 'Account' }, { name: 'VMs' }, { name: 'Usage' }
    ],
    components: {
      securitySchemes: {
        OAuth2: {
          type: 'oauth2',
          description: 'OAuth 2.0 client credentials. Use the client_id and client_secret you were given.',
          flows: { clientCredentials: { tokenUrl: '/api/v1/oauth/token', scopes: { vms: 'Manage your VMs, credits and usage' } } }
        }
      },
      schemas: {
        Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string', example: 'insufficient_credits' }, message: { type: 'string' } } } } },
        PageMeta: { type: 'object', properties: { page: { type: 'integer' }, per_page: { type: 'integer' }, total: { type: 'integer' }, total_pages: { type: 'integer' } } },
        Token: {
          type: 'object',
          properties: { access_token: { type: 'string' }, token_type: { type: 'string', example: 'Bearer' }, expires_in: { type: 'integer', example: 3600 }, scope: { type: 'string', example: 'vms' } }
        },
        Vm: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            status: { type: 'string', enum: ['provisioning', 'running', 'starting', 'stopping', 'stopped', 'restarting', 'deleting', 'unavailable', 'suspended', 'error', 'deleted'] },
            unavailable_since: { type: 'string', format: 'date-time', nullable: true, description: 'Set while status is unavailable.' },
            memory_mb: { type: 'number' }, cpu_cores: { type: 'number' }, disk_gb: { type: 'number' },
            price_per_hour: { type: 'number', description: 'Credits per hour at the price this VM was started under.' },
            price_per_second: { type: 'number' },
            credits_used: { type: 'number', description: 'Credits charged for this VM so far.' },
            runtime_seconds: { type: 'integer', description: 'Seconds charged so far.' },
            created_at: { type: 'string', format: 'date-time' },
            last_started_at: { type: 'string', format: 'date-time', nullable: true },
            stopped_at: { type: 'string', format: 'date-time', nullable: true },
            stop_reason: { type: 'string', nullable: true, enum: ['user', 'out_of_credits', null], description: 'out_of_credits: stopped because the balance ran out.' },
            delete_scheduled_at: { type: 'string', format: 'date-time', nullable: true, description: 'When a stopped VM that lost its credits will be deleted unless credits are added.' },
            ssh: { type: 'object', nullable: true, properties: { host: { type: 'string' }, port: { type: 'integer' }, user: { type: 'string', example: 'labuser' } } },
            error: { type: 'object', nullable: true, properties: { code: { type: 'string' }, message: { type: 'string' } } }
          }
        },
        CreateVm: {
          type: 'object', required: ['memory_mb', 'cpu_cores'], additionalProperties: false,
          properties: {
            name: { type: 'string', example: 'build-runner-1', description: 'Optional. Unique among your VMs.' },
            memory_mb: { type: 'number', example: 2048 },
            cpu_cores: { type: 'number', example: 1 },
            disk_gb: { type: 'number', example: 20, description: 'Optional. Defaults to the minimum allowed.' },
            ssh_public_keys: { type: 'array', maxItems: 5, items: { type: 'string' }, description: 'Optional. Extra public keys that may log in. You can always use the VM\'s own key too (see ssh-key).' }
          }
        },
        SshKey: {
          type: 'object',
          properties: { host: { type: 'string' }, port: { type: 'integer' }, user: { type: 'string' }, private_key: { type: 'string', description: 'PEM private key. Keep it secret.' }, public_key: { type: 'string' } }
        },
        Account: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            credits: { type: 'object', properties: { balance: { type: 'number' }, runway_seconds: { type: 'integer', nullable: true, description: 'How long the balance lasts at the current usage. null if nothing is running.' }, exhausted_since: { type: 'string', format: 'date-time', nullable: true } } },
            vms: { type: 'object', properties: { count: { type: 'integer' }, running: { type: 'integer' }, max: { type: 'integer' } } },
            limits: { type: 'object', properties: { memory_mb: ref('Range'), cpu_cores: ref('Range'), disk_gb: ref('Range') } }
          }
        },
        Range: { type: 'object', properties: { min: { type: 'number' }, max: { type: 'number' } } },
        Quote: { type: 'object', properties: { memory_mb: { type: 'number' }, cpu_cores: { type: 'number' }, disk_gb: { type: 'number' }, credits_per_second: { type: 'number' }, credits_per_hour: { type: 'number' }, credits_per_day: { type: 'number' } } },
        LedgerEntry: { type: 'object', properties: { id: { type: 'string' }, at: { type: 'string', format: 'date-time' }, type: { type: 'string', enum: ['topup', 'adjustment', 'refund'] }, credits: { type: 'number', description: 'Positive adds, negative removes.' }, balance_after: { type: 'number' }, note: { type: 'string', nullable: true } } },
        Usage: {
          type: 'object',
          properties: {
            from: { type: 'string', format: 'date' }, to: { type: 'string', format: 'date' }, vm_id: { type: 'string', nullable: true },
            total_credits: { type: 'number' }, total_seconds: { type: 'integer' },
            days: { type: 'array', items: { type: 'object', properties: { date: { type: 'string', format: 'date' }, credits: { type: 'number' }, seconds: { type: 'integer' }, vms: { type: 'array', items: { type: 'object', properties: { vm_id: { type: 'string' }, name: { type: 'string', nullable: true }, credits: { type: 'number' }, seconds: { type: 'integer' } } } } } } }
          }
        }
      }
    },
    paths: {
      '/api/v1/oauth/token': {
        post: {
          tags: ['Authentication'], summary: 'Get an access token', operationId: 'token', security: [],
          description: 'OAuth 2.0 client-credentials grant. Send the client id and secret in the body, or as HTTP Basic.',
          requestBody: {
            required: true,
            content: {
              'application/x-www-form-urlencoded': { schema: { type: 'object', required: ['grant_type'], properties: { grant_type: { type: 'string', enum: ['client_credentials'] }, client_id: { type: 'string' }, client_secret: { type: 'string' } } } },
              'application/json': { schema: { type: 'object', required: ['grant_type'], properties: { grant_type: { type: 'string', enum: ['client_credentials'] }, client_id: { type: 'string' }, client_secret: { type: 'string' } } } }
            }
          },
          responses: { 200: json(ref('Token'), 'A bearer token valid for one hour.'), 400: err('unsupported_grant_type or invalid request.'), 401: err('invalid_client: wrong id or secret, or the key was revoked.'), 403: err('access_denied: the API account is suspended.'), 429: err('Rate limit exceeded.') }
        }
      },
      '/api/v1/account': {
        get: { tags: ['Account'], summary: 'Credit balance, limits and VM counts', operationId: 'account', security: secured, responses: { 200: json({ type: 'object', properties: { data: ref('Account') } }, 'Your account.'), ...common } }
      },
      '/api/v1/pricing/quote': {
        get: {
          tags: ['Account'], summary: 'What a VM of a given size costs', operationId: 'quote', security: secured,
          parameters: [
            { name: 'memory_mb', in: 'query', required: true, schema: { type: 'number' } },
            { name: 'cpu_cores', in: 'query', required: true, schema: { type: 'number' } },
            { name: 'disk_gb', in: 'query', schema: { type: 'number' } }
          ],
          responses: { 200: json({ type: 'object', properties: { data: ref('Quote') } }, 'The price in credits.'), 422: err('The size is outside your allowed limits.'), ...common }
        }
      },
      '/api/v1/credits/ledger': {
        get: {
          tags: ['Account'], summary: 'Credits added to or taken from your balance', operationId: 'ledger', security: secured,
          parameters: [{ name: 'page', in: 'query', schema: { type: 'integer', default: 1 } }, { name: 'per_page', in: 'query', schema: { type: 'integer', default: 25, maximum: 100 } }],
          responses: { 200: json(page('LedgerEntry'), 'Newest first.'), ...common }
        }
      },
      '/api/v1/vms': {
        get: {
          tags: ['VMs'], summary: 'List your VMs', operationId: 'listVms', security: secured,
          parameters: [
            { name: 'page', in: 'query', schema: { type: 'integer', default: 1, minimum: 1 } },
            { name: 'per_page', in: 'query', schema: { type: 'integer', default: 25, minimum: 1, maximum: 100 } },
            { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Search in the name and id.' },
            { name: 'status', in: 'query', schema: { type: 'string' }, description: 'Only VMs in this status.' }
          ],
          responses: { 200: json(page('Vm'), 'Newest first.'), ...common }
        },
        post: {
          tags: ['VMs'], summary: 'Create a VM', operationId: 'createVm', security: secured,
          description: 'Starts creating a VM and starts the meter. Poll the VM until it is `running`. A failed creation is not charged.',
          parameters: [{ name: 'Idempotency-Key', in: 'header', schema: { type: 'string' }, description: 'Repeat a request safely: the same key returns the VM already created.' }],
          requestBody: { required: true, content: { 'application/json': { schema: ref('CreateVm') } } },
          responses: {
            ...vmResponse('Accepted. The VM is being created.', '202'),
            200: json({ type: 'object', properties: { data: ref('Vm') } }, 'This Idempotency-Key was already used: the VM created then.'),
            400: err('Invalid request.'),
            402: err('insufficient_credits: the balance does not cover this VM.'),
            409: err('vm_limit_reached or name_taken.'),
            422: err('invalid_spec (outside your limits) or invalid_ssh_key.'),
            503: err('capacity_unavailable or service_unavailable.'),
            ...common
          }
        }
      },
      '/api/v1/vms/{id}': {
        get: { tags: ['VMs'], summary: 'Get one VM', operationId: 'getVm', security: secured, parameters: [idParam], responses: { ...vmResponse('The VM.'), 404: err('Not found.'), ...common } },
        delete: {
          tags: ['VMs'], summary: 'Delete a VM and its data', operationId: 'deleteVm', security: secured, parameters: [idParam],
          description: 'Stops the meter and permanently removes the VM and its disk. This cannot be undone.',
          responses: { ...vmResponse('Deleted.'), ...vmResponse('Being deleted.', '202'), 404: err('Not found.'), 409: err('operation_in_progress.'), ...common }
        }
      },
      '/api/v1/vms/{id}/start': {
        post: { tags: ['VMs'], summary: 'Start a stopped VM', operationId: 'startVm', security: secured, parameters: [idParam], description: 'Needs enough credits. The meter starts now.', responses: { ...vmResponse('Accepted.', '202'), 402: err('insufficient_credits.'), 404: err('Not found.'), 409: err('invalid_state or operation_in_progress.'), ...common } }
      },
      '/api/v1/vms/{id}/stop': {
        post: { tags: ['VMs'], summary: 'Stop a running VM', operationId: 'stopVm', security: secured, parameters: [idParam], description: 'Your data is saved first. Billing ends at the moment you asked.', responses: { ...vmResponse('Accepted.', '202'), 404: err('Not found.'), 409: err('invalid_state or operation_in_progress.'), ...common } }
      },
      '/api/v1/vms/{id}/restart': {
        post: { tags: ['VMs'], summary: 'Restart a running VM', operationId: 'restartVm', security: secured, parameters: [idParam], description: 'Billing carries on during the restart. If the machine has crashed it is brought back.', responses: { ...vmResponse('Accepted.', '202'), 404: err('Not found.'), 409: err('invalid_state or operation_in_progress.'), ...common } }
      },
      '/api/v1/vms/{id}/ssh-key': {
        get: { tags: ['VMs'], summary: 'Get the SSH key and address of a VM', operationId: 'sshKey', security: secured, parameters: [idParam], description: 'Log in as `user` with the private key. Never share it.', responses: { 200: json({ type: 'object', properties: { data: ref('SshKey') } }, 'Connection details.'), 404: err('Not found.'), 409: err('The VM has no server yet.'), ...common } }
      },
      '/api/v1/usage': {
        get: {
          tags: ['Usage'], summary: 'Credits used per day', operationId: 'usage', security: secured,
          description: 'Every day in the range is returned, including days with no usage. UTC days. At most 366 days.',
          parameters: [
            { name: 'from', in: 'query', schema: { type: 'string', format: 'date' }, description: 'First day. Defaults to 29 days before `to`.' },
            { name: 'to', in: 'query', schema: { type: 'string', format: 'date' }, description: 'Last day. Defaults to today.' },
            { name: 'vm_id', in: 'query', schema: { type: 'string' }, description: 'Only this VM.' }
          ],
          responses: { 200: json({ type: 'object', properties: { data: ref('Usage') } }, 'Usage per day.'), 400: err('Bad date range.'), 404: err('vm_id not found.'), ...common }
        }
      }
    }
  }
}

module.exports = { build }
