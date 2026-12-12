'use strict'

// The encrypted file format of disaster-recovery backups. It is written and
// read as a stream, so a whole server disk never has to fit anywhere.
//
//   "SKDR1" | salt(16) | noncePrefix(4) | frame | frame | ... | last frame
//   frame = uint32 length (top bit set on the last) | AES-256-GCM(data) | tag
//
// Each frame is checked on its own and the last one is marked, so a damaged or
// cut-off file is refused instead of being restored in part. What is inside:
// uint32 length | metadata JSON | gzipped payload.

const crypto = require('crypto')
const zlib = require('zlib')
const { Transform, PassThrough, pipeline } = require('stream')

const MAGIC = Buffer.from('SKDR1')
const HEADER_BYTES = MAGIC.length + 16 + 4
const FRAME_BYTES = 1024 * 1024
const TAG_BYTES = 16
const LAST = 0x80000000
const MIN_PASSPHRASE = 10

function checkPassphrase (passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) {
    throw new Error(`The passphrase must be at least ${MIN_PASSPHRASE} characters`)
  }
  return passphrase
}

const deriveKey = (passphrase, salt) => crypto.scryptSync(passphrase, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })

function nonce (prefix, counter) {
  const out = Buffer.alloc(12)
  prefix.copy(out, 0)
  out.writeBigUInt64BE(BigInt(counter), 4)
  return out
}

function aad (header, last) { return Buffer.concat([header, Buffer.from([last ? 1 : 0])]) }

function encryptor (passphrase) {
  const salt = crypto.randomBytes(16)
  const prefix = crypto.randomBytes(4)
  const header = Buffer.concat([MAGIC, salt, prefix])
  const key = deriveKey(checkPassphrase(passphrase), salt)
  let pending = []
  let size = 0
  let counter = 0

  const frame = (data, last) => {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce(prefix, counter++))
    cipher.setAAD(aad(header, last))
    const body = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()])
    const length = Buffer.alloc(4)
    length.writeUInt32BE((body.length | (last ? LAST : 0)) >>> 0)
    return Buffer.concat([length, body])
  }

  const stream = new Transform({
    transform (chunk, _enc, done) {
      pending.push(chunk)
      size += chunk.length
      if (size > FRAME_BYTES) {
        let all = Buffer.concat(pending)
        // Always keep something back: the last frame has to be marked.
        while (all.length > FRAME_BYTES) {
          this.push(frame(all.subarray(0, FRAME_BYTES), false))
          all = all.subarray(FRAME_BYTES)
        }
        pending = [all]
        size = all.length
      }
      done()
    },
    flush (done) {
      this.push(frame(Buffer.concat(pending), true))
      done()
    }
  })
  stream.push(header)
  return stream
}

function decryptor (passphrase) {
  checkPassphrase(passphrase)
  let buffered = Buffer.alloc(0)
  let header = null
  let key = null
  let counter = 0
  let finished = false

  return new Transform({
    transform (chunk, _enc, done) {
      try {
        buffered = Buffer.concat([buffered, chunk])
        if (!header) {
          if (buffered.length < HEADER_BYTES) return done()
          if (!buffered.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('This is not a ServerKit recovery file')
          header = Buffer.from(buffered.subarray(0, HEADER_BYTES))
          key = deriveKey(passphrase, header.subarray(MAGIC.length, MAGIC.length + 16))
          buffered = buffered.subarray(HEADER_BYTES)
        }
        while (buffered.length >= 4) {
          const word = buffered.readUInt32BE(0)
          const last = word >= LAST
          const length = last ? word - LAST : word
          if (length < TAG_BYTES || length > FRAME_BYTES + TAG_BYTES) throw new Error('The file is damaged')
          if (buffered.length < 4 + length) break
          if (finished) throw new Error('The file is damaged')
          const body = buffered.subarray(4, 4 + length)
          const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce(header.subarray(HEADER_BYTES - 4), counter++))
          decipher.setAAD(aad(header, last))
          decipher.setAuthTag(body.subarray(length - TAG_BYTES))
          let plain
          try {
            plain = Buffer.concat([decipher.update(body.subarray(0, length - TAG_BYTES)), decipher.final()])
          } catch {
            throw new Error('Wrong passphrase, or the file is damaged')
          }
          this.push(plain)
          finished = last
          buffered = buffered.subarray(4 + length)
        }
        done()
      } catch (err) { done(err) }
    },
    flush (done) {
      done(finished && buffered.length === 0 ? null : new Error('The file is incomplete'))
    }
  })
}

// Writes [meta] and [source] into an encrypted file on [sink].
function writeArchive (passphrase, meta, source, sink) {
  const json = Buffer.from(JSON.stringify(meta))
  const head = Buffer.alloc(4)
  head.writeUInt32BE(json.length)
  const enc = encryptor(passphrase)
  const plain = new PassThrough()
  plain.write(Buffer.concat([head, json]))

  return new Promise((resolve, reject) => {
    const fail = (err) => { source.destroy(); plain.destroy(); enc.destroy(); sink.destroy(); reject(err) }
    pipeline(plain, enc, sink, (err) => err ? fail(err) : resolve())
    pipeline(source, zlib.createGzip({ level: 1 }), plain, (err) => { if (err) fail(err) })
  })
}

// Reads an encrypted file: resolves with { meta, payload } once the metadata
// is in. [payload] is a stream that errors if the rest of the file is bad, so
// whoever consumes it must see it END before trusting what they received.
function readArchive (passphrase, input) {
  return new Promise((resolve, reject) => {
    const dec = decryptor(passphrase)
    let head = Buffer.alloc(0)
    let started = false
    const gunzip = zlib.createGunzip()

    const splitter = new Transform({
      transform (chunk, _enc, done) {
        if (started) return done(null, chunk)
        head = Buffer.concat([head, chunk])
        if (head.length < 4 || head.length < 4 + head.readUInt32BE(0)) return done()
        const length = head.readUInt32BE(0)
        let meta
        try { meta = JSON.parse(head.subarray(4, 4 + length)) } catch { return done(new Error('The file is damaged')) }
        started = true
        resolve({ meta, payload: gunzip })
        done(null, head.subarray(4 + length))
      }
    })

    pipeline(input, dec, splitter, gunzip, (err) => {
      if (!err && started) return
      const why = err || new Error('The file is incomplete')
      if (started) gunzip.destroy(why)
      else reject(why)
    })
  })
}

module.exports = { writeArchive, readArchive, checkPassphrase, MIN_PASSPHRASE }
