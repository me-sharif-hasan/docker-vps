'use strict'

// The only place that sends SQL to the user database server.

const NAME = /^db_[0-9a-f]{12}$/
const PASSWORD = /^[A-Za-z0-9_-]{16,64}$/

const ident = (name) => {
  if (!NAME.test(name)) throw new Error('Invalid database name')
  return `"${name}"`
}
const secret = (password) => {
  if (!PASSWORD.test(password)) throw new Error('Invalid password')
  return `'${password}'`
}

const USER_DBS = "LIKE 'db\\_%'"

function createPgAdmin ({ url, Client }) {
  async function session (fn) {
    const client = new Client({ connectionString: url })
    await client.connect()
    try { return await fn((sql, values) => client.query(sql, values)) } finally { await client.end() }
  }

  const kick = (query, name) => query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [name])

  return {
    create: ({ name, password, connectionLimit }) => session(async (query) => {
      const id = ident(name)
      await query(`CREATE ROLE ${id} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT ${Number(connectionLimit)} PASSWORD ${secret(password)}`)
      // PostgreSQL 16+ needs membership before a role can be made an owner.
      await query(`GRANT ${id} TO CURRENT_USER`)
      await query(`CREATE DATABASE ${id} OWNER ${id}`)
      await query(`REVOKE CONNECT, TEMPORARY ON DATABASE ${id} FROM PUBLIC`)
      const { rows } = await query('SELECT pg_database_size($1) AS bytes', [name])
      return Number(rows[0].bytes)
    }),

    drop: (name) => session(async (query) => {
      const id = ident(name)
      await query(`DROP DATABASE IF EXISTS ${id} WITH (FORCE)`)
      await query(`DROP ROLE IF EXISTS ${id}`)
    }),

    setPassword: (name, password) => session((query) => query(`ALTER ROLE ${ident(name)} PASSWORD ${secret(password)}`)),

    setConnectionLimit: (name, limit) => session((query) => query(`ALTER ROLE ${ident(name)} CONNECTION LIMIT ${Number(limit)}`)),

    setReadOnly: (name, on) => session(async (query) => {
      const id = ident(name)
      await query(on ? `ALTER DATABASE ${id} SET default_transaction_read_only = on` : `ALTER DATABASE ${id} RESET default_transaction_read_only`)
      await kick(query, name)
    }),

    setLogin: (name, on) => session(async (query) => {
      await query(`ALTER ROLE ${ident(name)} ${on ? 'LOGIN' : 'NOLOGIN'}`)
      if (!on) await kick(query, name)
    }),

    // Size, lifetime session count and open connections of every user database.
    stats: () => session(async (query) => {
      const { rows } = await query(`SELECT d.datname, pg_database_size(d.datname) AS bytes, s.sessions, s.numbackends, s.xact_commit FROM pg_database d JOIN pg_stat_database s ON s.datid = d.oid WHERE d.datname ${USER_DBS}`)
      return new Map(rows.map((r) => [r.datname, {
        bytes: Number(r.bytes), sessions: Number(r.sessions), open: Number(r.numbackends), commits: Number(r.xact_commit)
      }]))
    }),

    // Query text is deliberately not read: it holds the users' own data.
    connections: (name = null) => session(async (query) => {
      if (name) ident(name)
      const { rows } = await query(`SELECT pid, datname, state, host(client_addr) AS client, application_name, backend_start FROM pg_stat_activity WHERE datname ${USER_DBS} AND ($1::text IS NULL OR datname = $1) ORDER BY backend_start`, [name])
      return rows.map((r) => ({
        pid: r.pid, database: r.datname, state: r.state || 'unknown', client: r.client,
        application: r.application_name || '', since: new Date(r.backend_start).getTime()
      }))
    }),

    terminate: (name, pid) => session(async (query) => {
      ident(name)
      const { rows } = await query('SELECT pg_terminate_backend(pid) AS done FROM pg_stat_activity WHERE datname = $1 AND pid = $2', [name, Number(pid)])
      return rows.length > 0 && rows[0].done === true
    }),

    server: () => session(async (query) => {
      const { rows } = await query("SELECT current_setting('server_version') AS version, current_setting('max_connections') AS max, (SELECT count(*) FROM pg_stat_activity WHERE datname IS NOT NULL) AS open")
      return { version: rows[0].version, maxConnections: Number(rows[0].max), openConnections: Number(rows[0].open) }
    })
  }
}

module.exports = { createPgAdmin, NAME }
