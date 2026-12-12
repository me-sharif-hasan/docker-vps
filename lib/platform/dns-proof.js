'use strict'

// What a customer's DNS says about one hostname. The CNAME target is unique to
// a server, so pointing at it is the proof that the name belongs to whoever
// runs that server. A root name cannot carry a CNAME: a CNAME under it (the
// wildcard, or www) proves ownership and its A record only has to reach us.

const net = require('net')
const systemDns = require('dns').promises
const customerIp = require('./customer-ip')
const { reason } = require('./reason')

const TRANSIENT = new Set(['ESERVFAIL', 'ETIMEOUT', 'ECONNREFUSED', 'EREFUSED', 'ECANCELLED'])
const ABSENT = new Set(['ENODATA', 'ENOTFOUND', 'ENOTIMP', 'EBADRESP', 'EBADNAME', 'EFORMERR'])
const PROOF_LABEL = 'sk-check'

const cloudflare = new net.BlockList()
for (const [ip, bits] of [['104.16.0.0', 13], ['104.24.0.0', 14], ['172.64.0.0', 13], ['188.114.96.0', 20], ['162.158.0.0', 15], ['173.245.48.0', 20], ['190.93.240.0', 20], ['198.41.128.0', 17]]) cloudflare.addSubnet(ip, bits)

const fault = (code, params, problem) => ({ problem, reason: reason(code, params) })
const NO_ANSWER = fault('dns_no_answer', {}, 'DNS did not answer. Try again in a minute.')

const trimDot = (s) => String(s).toLowerCase().replace(/\.$/, '')

class Unanswered extends Error {}

async function ask (resolver, method, name) {
  if (typeof resolver[method] !== 'function') return []
  try { return await resolver[method](name) } catch (err) {
    if (ABSENT.has(err.code)) return []
    if (TRANSIENT.has(err.code)) throw new Unanswered(err.code)
    throw err
  }
}

const pointsAt = async (resolver, name, target) => (await ask(resolver, 'resolveCname', name)).map(trimDot).includes(target)

// The zone's own nameservers. A public resolver remembers "no such name" for up
// to half an hour, so someone who checks before adding a record would be told it
// is missing long after it exists.
async function authoritative (base, via = systemDns) {
  const labels = base.split('.')
  for (let i = 0; i <= labels.length - 2; i++) {
    let names
    try { names = await via.resolveNs(labels.slice(i).join('.')) } catch { continue }
    const servers = (await Promise.all(names.map(n => via.resolve4(n).catch(() => [])))).flat()
    if (!servers.length) continue
    const direct = new systemDns.Resolver({ timeout: 3000, tries: 2 })
    direct.setServers(servers.slice(0, 4))
    return direct
  }
  return via
}

// state: 'ok' | 'missing' | 'wrong'
async function cnameState (resolver, name, target) {
  const [cname] = (await ask(resolver, 'resolveCname', name)).map(trimDot)
  if (cname === target) return { state: 'ok' }
  if (cname) return { state: 'wrong', ...fault('dns_wrong_target', { host: name, found: cname, expected: target }, `${name} points to ${cname}, expected ${target}.`) }
  const addresses = await ask(resolver, 'resolve4', name)
  if (addresses.some(a => cloudflare.check(a))) return { state: 'wrong', ...fault('dns_proxied', { host: name }, `${name} goes through Cloudflare's proxy. Set the record to "DNS only" (grey cloud).`) }
  if (addresses.length) return { state: 'wrong', ...fault('dns_has_a', { host: name, expected: target }, `${name} has an A record. Replace it with a CNAME to ${target}.`) }
  return { state: 'missing', ...fault('dns_no_cname', { host: name }, `${name} has no CNAME record yet.`) }
}

async function rootState (resolver, host, settings, now) {
  const wanted = customerIp.current(settings)
  if (!wanted) return { state: 'missing', ...fault('dns_no_address', {}, 'Our address for root domains is not set up yet. Subdomains already work.') }
  const addresses = await ask(resolver, 'resolve4', host)
  if (!addresses.length) return { state: 'missing', ...fault('dns_no_a', { host }, `${host} has no A record yet.`) }
  if (addresses.some(a => cloudflare.check(a))) return { state: 'wrong', ...fault('dns_proxied', { host }, `${host} goes through Cloudflare's proxy. Set the record to "DNS only" (grey cloud).`) }
  const old = customerIp.previous(settings, now).find(p => addresses.includes(p.ip))
  const stray = addresses.find(a => a !== wanted && !(old && a === old.ip))
  if (stray) return { state: 'wrong', ...fault('dns_wrong_ip', { host, found: stray, expected: wanted }, `${host} points to ${stray}, expected ${wanted}.`) }
  if (addresses.includes(wanted)) return { state: 'ok' }
  const date = new Date(old.until).toISOString().slice(0, 10)
  return { state: 'ok', notice: `${old.ip} is our old address. Change the A record to ${wanted} before ${date}.`, noticeReason: reason('dns_old_ip', { old: old.ip, new: wanted, date }) }
}

// Things that would stop a browser or the certificate authority.
async function blockers (resolver, host, base) {
  const problems = []
  if ((await ask(resolver, 'resolve6', host)).length) problems.push(fault('dns_ipv6', { host }, `Remove the AAAA (IPv6) record of ${host}.`))
  for (const name of new Set([host, base])) {
    const issuers = (await ask(resolver, 'resolveCaa', name)).filter(r => typeof r.issue === 'string')
    if (!issuers.length) continue
    if (!issuers.some(r => r.issue.split(';')[0].trim() === 'letsencrypt.org')) problems.push(fault('dns_caa', { host: name }, `A CAA record on ${name} blocks certificates. Allow letsencrypt.org.`))
    break
  }
  return problems
}

// One hostname under a customer's domain `base`, for one server.
// Returns { ok, transient, problem, notice }.
async function checkHost ({ host, base, target, settings, resolver, now = Date.now() }) {
  resolver = resolver || await authoritative(base)
  try {
    if (host === base) {
      let proven = false
      for (const label of [PROOF_LABEL, 'www']) proven = proven || await pointsAt(resolver, `${label}.${host}`, target)
      if (!proven) return { ok: false, ...fault('dns_need_proof', { host, expected: target }, `Add a CNAME record for * (or www) to ${target}. It proves ${host} is yours.`) }
      const root = await rootState(resolver, host, settings, now)
      if (root.state !== 'ok') return { ok: false, problem: root.problem, reason: root.reason }
      const [problem] = await blockers(resolver, host, base)
      return problem ? { ok: false, ...problem } : { ok: true, notice: root.notice, noticeReason: root.noticeReason }
    }
    const cname = await cnameState(resolver, host, target)
    if (cname.state !== 'ok') return { ok: false, problem: cname.problem, reason: cname.reason }
    const [problem] = await blockers(resolver, host, base)
    return problem ? { ok: false, ...problem } : { ok: true }
  } catch (err) {
    if (err instanceof Unanswered) return { ok: false, transient: true, ...NO_ANSWER }
    throw err
  }
}

// The two records of a whole domain, each judged on its own.
async function checkDomain ({ base, target, settings, resolver, now = Date.now() }) {
  resolver = resolver || await authoritative(base)
  try {
    const wildcard = await cnameState(resolver, `${PROOF_LABEL}.${base}`, target)
    const www = wildcard.state === 'ok' ? null : await cnameState(resolver, `www.${base}`, target)
    const root = await rootState(resolver, base, settings, now)
    const faults = [...await blockers(resolver, base, base)]
    if (wildcard.state !== 'ok' && www?.state !== 'ok') {
      const star = (text) => String(text).replace(`${PROOF_LABEL}.`, '*.')
      const { code, params } = wildcard.reason
      faults.push(fault(code, { ...params, host: star(params.host) }, star(wildcard.problem)))
    }
    if (root.problem) faults.push(root)
    if (root.notice) faults.push({ problem: root.notice, reason: root.noticeReason })
    return { root: root.state, wildcard: wildcard.state, proven: wildcard.state === 'ok' || www?.state === 'ok', detail: faults.map(f => f.problem), reasons: faults.map(f => f.reason) }
  } catch (err) {
    if (err instanceof Unanswered) return { transient: true, root: 'missing', wildcard: 'missing', proven: false, detail: [NO_ANSWER.problem], reasons: [NO_ANSWER.reason] }
    throw err
  }
}

module.exports = { checkHost, checkDomain, authoritative, PROOF_LABEL }
