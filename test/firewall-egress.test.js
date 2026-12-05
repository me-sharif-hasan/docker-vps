'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { ensureEgressBlockRules, getEgressFirewallStatus, ABUSE_PORTS } = require('../firewall-egress')
const { install, uninstall } = require('./helpers/fake-exec')

const rule = (port) => `-A OUTPUT -p tcp -m owner --uid-owner 1001 -m tcp --dport ${port} -j DROP`

// A machine with iptables 1.8.9: `-C` claims every rule exists, `-S` tells the truth.
function brokenCheckMachine (chains) {
  return install({
    exec: (cmd, args) => {
      const argv = cmd === 'sudo' ? args : [cmd, ...args]
      if (argv[0] === 'id') return { stdout: '1001\n' }
      const [bin, op] = argv
      if (op === '-S') return { stdout: ['-P OUTPUT ACCEPT', ...chains[bin]].join('\n') + '\n' }
      if (op === '-A') chains[bin].push(rule(argv[argv.indexOf('--dport') + 1]))
      return { stdout: '' }
    }
  })
}

test('missing abuse blocks are added even when "iptables -C" wrongly says they exist', async (t) => {
  const chains = { 'iptables-legacy': ABUSE_PORTS.map(rule), 'ip6tables-legacy': [rule(25)] }
  brokenCheckMachine(chains)
  t.after(uninstall)

  const before = await getEgressFirewallStatus()
  assert.equal(before.allActive, false)
  assert.deepEqual(before.ports.filter(p => p.v6).map(p => p.port), [25])

  await ensureEgressBlockRules()
  await ensureEgressBlockRules() // no duplicates on the next tick

  assert.equal(chains['iptables-legacy'].length, ABUSE_PORTS.length)
  assert.equal(chains['ip6tables-legacy'].length, ABUSE_PORTS.length)
  assert.equal((await getEgressFirewallStatus()).allActive, true)
})

test('a similar port number does not count as blocked', async (t) => {
  const chains = { 'iptables-legacy': [rule(2323), rule(4455)], 'ip6tables-legacy': [] }
  brokenCheckMachine(chains)
  t.after(uninstall)
  assert.ok((await getEgressFirewallStatus()).ports.every(p => !p.v4))
})
