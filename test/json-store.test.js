'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { loadJson, saveJson, isDegraded, loadWarnings } = require('../lib/json-store')

function tmpFile (name = 'data.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstore-'))
  return path.join(dir, name)
}

test('missing file returns the fallback and creates nothing', () => {
  const f = tmpFile()
  assert.deepEqual(loadJson(f, { a: 1 }), { a: 1 })
  assert.equal(fs.existsSync(f), false)
})

test('save then load round-trips', () => {
  const f = tmpFile()
  saveJson(f, { x: [1, 2] })
  assert.deepEqual(loadJson(f, null), { x: [1, 2] })
})

test('second save keeps the previous good copy as .bak and leaves no temp file', () => {
  const f = tmpFile()
  saveJson(f, { v: 1 })
  saveJson(f, { v: 2 })
  assert.deepEqual(JSON.parse(fs.readFileSync(`${f}.bak`, 'utf8')), { v: 1 })
  assert.deepEqual(fs.readdirSync(path.dirname(f)).filter(n => n.includes('.tmp-')), [])
})

test('corrupt file is moved aside, not overwritten, and .bak is used', () => {
  const f = tmpFile()
  saveJson(f, { v: 1 })
  saveJson(f, { v: 2 })
  fs.writeFileSync(f, '{"v": 3, "trunc')
  const loaded = loadJson(f, {})
  assert.deepEqual(loaded, { v: 1 })
  const kept = fs.readdirSync(path.dirname(f)).filter(n => n.includes('.corrupt-'))
  assert.equal(kept.length, 1)
  assert.equal(fs.readFileSync(path.join(path.dirname(f), kept[0]), 'utf8'), '{"v": 3, "trunc')
  assert.equal(isDegraded(f), false) // recovered from backup
})

test('corrupt file with no backup: fallback returned, original preserved, store marked degraded', () => {
  const f = tmpFile()
  fs.writeFileSync(f, 'not json')
  const loaded = loadJson(f, { empty: true })
  assert.deepEqual(loaded, { empty: true })
  assert.ok(fs.readdirSync(path.dirname(f)).some(n => n.includes('.corrupt-')))
  assert.equal(isDegraded(f), true)
  assert.ok(loadWarnings.some(w => w.file === f))
})
