'use strict'

const { GoogleIdentityError } = require('../lib/platform/google-identity')

// Turns a database action into a response; only refusals keep their wording.
function answer (run) {
  return async (request, reply) => {
    try {
      return { success: true, data: await run(request) }
    } catch (err) {
      const known = !!(err.reason || err instanceof GoogleIdentityError || /Google account/.test(err.message))
      if (!known) request.log.error(err)
      // 401 would tell the app its own token is bad and make it sign again.
      const status = err.statusCode === 401 ? 403 : err.statusCode
      return reply.code(status || (known ? 400 : 500))
        .send({ success: false, error: known ? err.message : 'Something went wrong. Try again.', ...(err.reason || {}) })
    }
  }
}

const DB_ID = '^db_[0-9a-f]{12}$'
const limit = (max) => ({ rateLimit: { max, timeWindow: '1 minute' } })

module.exports = { answer, DB_ID, limit }
