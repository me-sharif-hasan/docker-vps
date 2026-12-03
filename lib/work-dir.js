'use strict'

const fs = require('fs')
const path = require('path')
const { dataFile } = require('./platform/paths')

// Scratch space for whole-disk backup archives. Not the system temp folder:
// on the production host that is a small RAM disk, smaller than one server.

function workFile (name) {
  const dir = process.env.LABS_TMP_DIR || dataFile('tmp')
  fs.mkdirSync(dir, { recursive: true })
  return path.join(dir, name)
}

module.exports = { workFile }
