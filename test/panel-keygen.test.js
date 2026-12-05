'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { pathToFileURL } = require('url')
const { parsePublicKey } = require('../lib/platform/ssh-keys')

const load = () => import(pathToFileURL(path.join(__dirname, '..', 'user-panel', 'src', 'lib', 'keygen.js')).href)

function hasSshKeygen () {
  try { execFileSync('ssh-keygen', ['-?'], { stdio: 'ignore' }) } catch (err) { return err.code !== 'ENOENT' }
  return true
}

for (const type of ['ed25519', 'rsa']) {
  test(`a generated ${type} key is accepted by the platform and read by OpenSSH`, async (t) => {
    const { generateKeyPair } = await load()
    const pair = await generateKeyPair(type, 'my laptop')
    const parsed = parsePublicKey(pair.publicKey)
    assert.equal(parsed.type, type === 'rsa' ? 'ssh-rsa' : 'ssh-ed25519')
    assert.equal(parsed.comment, 'my-laptop')
    if (!hasSshKeygen()) return t.diagnostic('ssh-keygen not found: private key not checked')

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keygen-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const file = path.join(dir, pair.fileName)
    fs.writeFileSync(file, pair.privateKey, { mode: 0o600 })
    // OpenSSH derives the public half from the private file: they must match.
    const derived = execFileSync('ssh-keygen', ['-y', '-P', '', '-f', file], { encoding: 'utf8' })
    assert.equal(derived.trim().split(/\s+/).slice(0, 2).join(' '), parsed.publicKey)
  })
}

test('pasted keys are cleaned up or explained', async () => {
  const { generateKeyPair, readPastedKey } = await load()
  const { publicKey } = await generateKeyPair('ed25519', 'x')
  const [type, body] = publicKey.split(' ')
  const accepts = (input) => assert.equal(parsePublicKey(readPastedKey(input).publicKey).publicKey, `${type} ${body}`)

  accepts(`  ${publicKey}  `)
  accepts(`${type} ${body.slice(0, 30)}\r\n${body.slice(30)}`)
  accepts(`${type}\n${body}`)
  accepts(`---- BEGIN SSH2 PUBLIC KEY ----\nComment: "putty \\nlong"\n${body.slice(0, 40)}\n${body.slice(40)}\n---- END SSH2 PUBLIC KEY ----`)

  const secret = readPastedKey((await generateKeyPair('ed25519', 'x')).privateKey)
  assert.equal(secret.secret, true)
  assert.equal(secret.publicKey, undefined)
  assert.match(readPastedKey('ssh-keygen -t ed25519').problem, /Generate/)
  assert.match(readPastedKey(`${publicKey}\n${publicKey}`).problem, /one key/)
})
