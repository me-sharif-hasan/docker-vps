'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')

const { settings } = require('../settings')
const { panelUrl, redirectFor } = require('../lib/platform/panel-address')

const get = (host, url = '/panel/', method = 'GET') => ({ method, url, headers: { host } })

test('the app is told an address only when one is configured', () => {
  settings.panelDomain = 'panel.example'
  assert.equal(panelUrl(), 'https://panel.example/panel/')
  settings.panelDomain = ''
  assert.equal(panelUrl(), null)
  assert.equal(redirectFor(get('api.example')), null)
})

test('only panel pages move, and never for the API or an IP address', () => {
  settings.panelDomain = 'panel.example'
  assert.equal(redirectFor(get('api.example')), 'https://panel.example/panel/')
  assert.equal(redirectFor(get('api.example', '/panel?x=1')), 'https://panel.example/panel/?x=1')
  assert.equal(redirectFor(get('panel.example')), null)
  assert.equal(redirectFor(get('api.example', '/api/panel/signin', 'POST')), null)
  assert.equal(redirectFor(get('api.example', '/labs/panel/account', 'POST')), null)
  assert.equal(redirectFor(get('api.example', '/panelling')), null)
  assert.equal(redirectFor(get('1.2.3.4')), null)
  assert.equal(redirectFor(get('localhost:9091')), null)
  settings.panelDomain = ''
})
