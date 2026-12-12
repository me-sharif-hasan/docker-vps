'use strict'

const fs = require('fs')

// Crash-safe JSON persistence shared by every file-backed store.
//
// Fixes the old pattern (writeFileSync straight over the live file, and
// "parse failed -> start empty"): a crash mid-write left a truncated file,
// the next boot read it as empty, and the next save overwrote it, losing
// every record.
//
//  * saveJson writes a temp file, fsyncs it, keeps the previous good file
//    as <file>.bak, then renames the temp file over the live one.
//  * loadJson never silently discards data. A file that exists but does
//    not parse is moved aside to <file>.corrupt-<time> (kept for manual
//    recovery), <file>.bak is tried next, and the failure is recorded in
//    loadWarnings so callers can refuse destructive work (see
//    persisted-lab-lifecycle's reclaim sweep) while the data is in doubt.

const loadWarnings = []

function tryParse (file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function loadJson (file, fallback) {
  if (!fs.existsSync(file)) return fallback

  try {
    return tryParse(file)
  } catch (err) {
    const moved = `${file}.corrupt-${Date.now()}`
    try { fs.renameSync(file, moved) } catch { /* nothing more to do */ }

    const bak = `${file}.bak`
    let recovered
    let usedBackup = false
    if (fs.existsSync(bak)) {
      try {
        recovered = tryParse(bak)
        usedBackup = true
      } catch { /* backup bad too */ }
    }

    loadWarnings.push({
      file,
      at: Date.now(),
      error: err.message,
      movedTo: moved,
      recoveredFromBackup: usedBackup
    })
    console.error(`[json-store] ${file} was unreadable (${err.message}); moved to ${moved}; ` +
      (usedBackup ? 'recovered from .bak' : 'starting empty - manual recovery needed'))

    return usedBackup ? recovered : fallback
  }
}

// Set while a restore replaces the files: what is in memory is stale, and
// saving it would undo the restore before the restart.
let frozen = false
function freeze (on = true) { frozen = on }

function saveJson (file, data) {
  if (frozen) return
  const tmp = `${file}.tmp-${process.pid}`
  const body = JSON.stringify(data, null, 2)
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeSync(fd, body)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  if (fs.existsSync(file)) {
    try { fs.copyFileSync(file, `${file}.bak`) } catch { /* backup is best effort */ }
  }
  fs.renameSync(tmp, file)
}

// True when [file] hit a load problem that was NOT cleanly recovered from
// backup - i.e. the in-memory data may be missing records.
function isDegraded (file) {
  return loadWarnings.some(w => w.file === file && !w.recoveredFromBackup)
}

module.exports = { freeze, loadJson, saveJson, isDegraded, loadWarnings }
