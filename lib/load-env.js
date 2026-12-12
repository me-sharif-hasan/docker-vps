'use strict'

// Reads .env for anything not already in the environment. A normal deploy
// sources the file itself; this covers a restart after a disaster restore has
// written it, and a plain `node server.js` on a new machine.

const fs = require('fs')
const path = require('path')

function parseEnv (text) {
  const out = {}
  for (const line of String(text).split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*?)\s*$/.exec(line)
    if (!m) continue
    const quoted = /^(['"])(.*)\1$/.exec(m[2])
    out[m[1]] = quoted ? quoted[2] : m[2]
  }
  return out
}

function loadEnv (file = path.join(__dirname, '..', '.env')) {
  if (!fs.existsSync(file)) return
  for (const [key, value] of Object.entries(parseEnv(fs.readFileSync(file, 'utf8')))) {
    if (process.env[key] === undefined) process.env[key] = value
  }
}

module.exports = { parseEnv, loadEnv }
