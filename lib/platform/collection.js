'use strict'

const { loadJson, saveJson } = require('../json-store')
const { dataFile } = require('./paths')

// A durable id -> record map backed by one crash-safe JSON file (see
// lib/json-store.js). Records are plain objects; callers mutate then set().
function createCollection (fileName) {
  const file = dataFile(fileName)
  const map = new Map(Object.entries(loadJson(file, {})))

  const save = () => saveJson(file, Object.fromEntries(map))

  return {
    file,
    get: (id) => map.get(id) || null,
    set (id, record) { map.set(id, record); save(); return record },
    remove (id) { const had = map.delete(id); if (had) save(); return had },
    all: () => Array.from(map.values()),
    entries: () => Array.from(map.entries()),
    find: (pred) => { for (const r of map.values()) if (pred(r)) return r; return null },
    filter: (pred) => Array.from(map.values()).filter(pred),
    size: () => map.size
  }
}

module.exports = { createCollection }
