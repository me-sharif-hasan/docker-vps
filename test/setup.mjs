// Preloaded into every test process (see package.json "test"): each process
// gets its own empty data directories, so tests can never read or overwrite
// the real stores and never race each other.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'labs-test-'))
process.env.LABS_STORE_DIR ||= path.join(root, 'store')
process.env.LABS_DATA_DIR ||= path.join(root, 'data')
fs.mkdirSync(process.env.LABS_STORE_DIR, { recursive: true })
fs.mkdirSync(process.env.LABS_DATA_DIR, { recursive: true })
