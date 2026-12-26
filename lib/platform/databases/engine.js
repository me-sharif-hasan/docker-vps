'use strict'

const { createPgAdmin } = require('./pg-admin')

let override = null

function engine () {
  if (override) return override
  const url = process.env.PG_ADMIN_URL
  if (!url) return null
  return createPgAdmin({ url, Client: require('pg').Client })
}

function setEngine (fake) { override = fake }

module.exports = { engine, setEngine }
