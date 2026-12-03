'use strict'

const path = require('path')

// Where the legacy single-file stores live: the repo root, as always. Tests
// set LABS_STORE_DIR so parallel test processes never share (and corrupt)
// the real data files.
function storePath (name) {
  return path.join(process.env.LABS_STORE_DIR || path.join(__dirname, '..'), name)
}

module.exports = { storePath }
