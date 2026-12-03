'use strict'

const fs = require('fs')
const path = require('path')

// All platform (user panel / App Server) data files live under one
// directory, git-ignored, which survives deploys (deploy.sh only does
// `git checkout -f`, which leaves untracked files alone). Override with
// LABS_DATA_DIR (tests do).
function dataDir () {
  const dir = process.env.LABS_DATA_DIR || path.join(__dirname, '..', '..', 'data')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function dataFile (name) {
  return path.join(dataDir(), name)
}

module.exports = { dataDir, dataFile }
