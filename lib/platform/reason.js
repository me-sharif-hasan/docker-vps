'use strict'

// Why something was refused, as a code and its values, so a client can say it
// in the reader's language. The English text stays for the ones that cannot.

const reason = (code, params = {}) => ({ code, params })

const refusal = (code, text, { params, statusCode } = {}) =>
  Object.assign(new Error(text), { reason: reason(code, params) }, statusCode ? { statusCode } : {})

module.exports = { reason, refusal }
