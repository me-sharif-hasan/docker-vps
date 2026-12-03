'use strict'

// Fastify answers 400 "Body cannot be empty when content-type is set to
// 'application/json'" to a request that declares JSON but sends no body.
// Browsers/clients that always attach that header made every bodyless
// DELETE and POST (e.g. the admin panel's "Force destroy") fail before
// reaching their handler.
//
// Fix: when a request declares JSON but has no body at all, drop the
// content-type so Fastify skips body parsing. Requests that DO carry a body
// are untouched and still go through Fastify's own (prototype-poisoning
// safe) JSON parser, so malformed bodies are still rejected as before.

function hasNoBody (headers) {
  const len = headers['content-length']
  if (len !== undefined) return Number(len) === 0
  return headers['transfer-encoding'] === undefined
}

function dropEmptyJsonContentType (request) {
  const ct = request.headers['content-type']
  if (ct && /^application\/json/i.test(ct) && hasNoBody(request.headers)) {
    delete request.headers['content-type']
  }
}

function register (app) {
  app.addHook('onRequest', async (request) => dropEmptyJsonContentType(request))
}

module.exports = { register, dropEmptyJsonContentType, hasNoBody }
