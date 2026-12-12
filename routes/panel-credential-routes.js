'use strict'

const credentials = require('../lib/platform/credentials')
const google = require('../lib/platform/google-identity')
const { completeSignIn } = require('../lib/platform/panel-session')
const { settings } = require('../settings')

// Web panel sign-in with Google or email and password, next to the pairing
// code in panel-routes.js. Both end in completeSignIn, so 2FA still applies.

const limit = (max) => ({ rateLimit: { max, timeWindow: '1 minute' } })
// Someone registered on the web may have no device yet.
const latestDevice = (account) => account.deviceIds[account.deviceIds.length - 1] || 'web'
const NOT_CONNECTED = 'No account uses that Google account, and new sign-ups are closed right now.'

module.exports = async function panelCredentialRoutes (app) {
  const ok = (data) => ({ success: true, data })
  const deny = (reply, code, error) => reply.code(code).send({ success: false, error })

  app.get('/api/panel/signin/options', async () => ok({ googleClientId: google.clientIds()[0] || null, signupOpen: !!settings.webSignupEnabled }))

  app.post('/api/panel/signin/google', {
    config: limit(10),
    schema: { body: { type: 'object', required: ['idToken'], properties: { idToken: { type: 'string', maxLength: 4096 } } } }
  }, async (request, reply) => {
    let identity
    try { identity = await google.verifyIdToken(request.body.idToken) } catch (err) { return deny(reply, err.statusCode || 401, err.message) }
    const account = credentials.findByGoogle(identity) ||
      credentials.registerWithGoogle(identity, { allowNew: settings.webSignupEnabled })
    if (!account) return deny(reply, 401, NOT_CONNECTED)
    return ok(completeSignIn(request, account, latestDevice(account)))
  })

  app.post('/api/panel/signin/password', {
    config: limit(5),
    schema: { body: { type: 'object', required: ['email', 'password'], properties: { email: { type: 'string', maxLength: 254 }, password: { type: 'string', maxLength: 256 } } } }
  }, async (request, reply) => {
    let account
    try { account = await credentials.checkPassword(request.body.email, request.body.password) } catch (err) { return deny(reply, 401, err.message) }
    return ok(completeSignIn(request, account, latestDevice(account)))
  })

  app.post('/api/panel/signin/setup', {
    config: limit(5),
    schema: { body: { type: 'object', required: ['token', 'password'], properties: { token: { type: 'string', maxLength: 100 }, password: { type: 'string', maxLength: 256 } } } }
  }, async (request, reply) => {
    let account
    try { account = await credentials.redeemSetupToken(request.body.token, request.body.password) } catch (err) { return deny(reply, 400, err.message) }
    return ok(completeSignIn(request, account, latestDevice(account)))
  })
}
