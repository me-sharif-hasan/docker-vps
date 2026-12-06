'use strict'

const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

// Public landing page for the platform, served at /. Static HTML in landing/
// with one placeholder, __STORE_URL__, filled in when the server starts so the
// Play link can be changed with PLAY_STORE_URL (no rebuild). scene.js is the
// 3D server, built from landing/src/scene.js (see landing/package.json); the
// page loads it only after first paint, so it never blocks the content.
// /dashboard (admin) and /panel (user panel) are untouched.
//
// Files are compressed once at start-up (brotli, with gzip as a fallback) so
// the 3D bundle is a ~100 KB download instead of ~490 KB.

const DIR = path.join(__dirname, '..', 'landing')
const DEFAULT_STORE = 'https://play.google.com/store/apps/details?id=com.iishanto.servermanager'

function pack (buf) {
  return {
    raw: buf,
    br: zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }),
    gz: zlib.gzipSync(buf, { level: 9 })
  }
}

module.exports = async function landingRoutes (app) {
  const storeUrl = process.env.PLAY_STORE_URL || DEFAULT_STORE
  const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8').split('__STORE_URL__').join(storeUrl.replace(/"/g, '&quot;'))

  const files = {
    '/': { body: pack(Buffer.from(html)), type: 'text/html; charset=utf-8', cache: 'public, max-age=300' },
    '/scene.js': { body: pack(fs.readFileSync(path.join(DIR, 'scene.js'))), type: 'text/javascript; charset=utf-8', cache: 'public, max-age=3600' },
    '/logo.png': { body: { raw: fs.readFileSync(path.join(DIR, 'logo.png')) }, type: 'image/png', cache: 'public, max-age=86400' },
    '/favicon.ico': { body: { raw: fs.readFileSync(path.join(DIR, 'favicon.ico')) }, type: 'image/x-icon', cache: 'public, max-age=86400' }
  }

  // Shown on a server's own address when nothing in it answers (nginx proxies
  // those visitors here, see lib/sni-router.js). Never indexed, never cached.
  const parked = fs.readFileSync(path.join(DIR, 'parked.html'), 'utf8').split('__STORE_URL__').join(storeUrl.replace(/"/g, '&quot;'))
  app.get('/_parked', async (request, reply) => {
    const domain = require('../settings').settings.sitesDomain
    const home = domain ? `https://${domain}/` : '/'
    return reply.header('Cache-Control', 'no-store').header('X-Robots-Tag', 'noindex').header('X-Content-Type-Options', 'nosniff').type('text/html; charset=utf-8').send(parked.split('__HOME_URL__').join(home))
  })

  for (const [url, f] of Object.entries(files)) {
    app.get(url, async (request, reply) => {
      const ae = String(request.headers['accept-encoding'] || '')
      let body = f.body.raw
      if (f.body.br && /\bbr\b/.test(ae)) { body = f.body.br; reply.header('Content-Encoding', 'br') }
      else if (f.body.gz && /\bgzip\b/.test(ae)) { body = f.body.gz; reply.header('Content-Encoding', 'gzip') }
      reply.header('Vary', 'Accept-Encoding').header('Cache-Control', f.cache).header('X-Content-Type-Options', 'nosniff').type(f.type)
      if (url === '/') reply.header('Referrer-Policy', 'strict-origin-when-cross-origin')
      return reply.send(body)
    })
  }
}
