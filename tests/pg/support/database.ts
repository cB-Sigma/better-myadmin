import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type pg from 'pg'
import { connect, quoteIdent, rawQuery } from './client.ts'
import { psql } from './docker.ts'

/**
 * Throwaway databases, one or more per test file, so files can run side by side on one server.
 *
 * A fixture (kitchen sink, Pagila) is loaded once per server into a template database named after
 * the hash of its files; each test database is then `CREATE DATABASE … TEMPLATE`, which copies files
 * and takes well under a second. An advisory lock keeps two files from building the same template.
 */
const here = dirname(fileURLToPath(import.meta.url))
export const fixturesDir = resolve(here, '../fixtures')
export const fixture = (name: string) => readFileSync(resolve(fixturesDir, name), 'utf8')

const created = new Set<string>()

/** A fresh name: `bma_<label>_<random>` (lower case, so it never needs quoting). */
export function databaseName(label: string): string {
  return `bma_${label.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_${process.pid}_${randomBytes(4).toString('hex')}`
}

async function withMaintenance<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect()
  try {
    return await fn(client)
  } finally {
    await client.end()
  }
}

export interface CreateDatabaseOptions {
  /** copy this database (it must have no other session); default `template0`, a pristine one */
  template?: string
  /** the owner role; default the superuser */
  owner?: string
}

/** Creates a database and remembers it for {@link dropCreatedDatabases}. Returns its name. */
export async function createDatabase(label: string, opts: CreateDatabaseOptions = {}): Promise<string> {
  const name = databaseName(label)
  await withMaintenance(async (client) => {
    const owner = opts.owner ? ` OWNER ${quoteIdent(opts.owner)}` : ''
    await client.query(
      `CREATE DATABASE ${quoteIdent(name)} TEMPLATE ${quoteIdent(opts.template ?? 'template0')}${owner}`,
    )
  })
  created.add(name)
  return name
}

/** Drops a database, ending the sessions still connected to it. */
export async function dropDatabase(name: string): Promise<void> {
  await withMaintenance((client) => client.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`))
  created.delete(name)
}

/** Drops every database this process created: call it from `afterAll`. */
export async function dropCreatedDatabases(): Promise<void> {
  for (const name of [...created]) await dropDatabase(name)
}

export interface Template {
  /** part of the template's name */
  label: string
  /** fixture files (relative to tests/pg/fixtures), loaded in order with the server's psql */
  files: string[]
}

export const KITCHEN_SINK: Template = { label: 'kitchen_sink', files: ['kitchen-sink.sql'] }
export const PAGILA: Template = {
  label: 'pagila',
  files: ['pagila/pagila-schema.sql', 'pagila/pagila-data.sql'],
}

/** The template database of a fixture on this server, built the first time it is asked for. */
export async function templateDatabase(tpl: Template): Promise<string> {
  const scripts = tpl.files.map((f) => fixture(f))
  const hash = createHash('sha256')
  for (const s of scripts) hash.update(s)
  const name = `bma_tpl_${tpl.label}_${hash.digest('hex').slice(0, 10)}`
  await withMaintenance(async (client) => {
    // the lock is per session: taken before the look-up, released when the template is complete
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [name])
    try {
      const exists = await rawQuery(
        client,
        'SELECT datistemplate::text FROM pg_database WHERE datname = $1',
        [name],
      )
      if (exists.rows[0]?.[0] === 'true') return
      // a half-built one (an interrupted run) is not marked as a template: start again
      await client.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`)
      await client.query(`CREATE DATABASE ${quoteIdent(name)} TEMPLATE template0`)
      for (const script of scripts) await psql(name, script)
      await client.query(`ALTER DATABASE ${quoteIdent(name)} IS_TEMPLATE true`)
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [name])
    }
  })
  return name
}

/** A fresh copy of a fixture. Returns the database's name. */
export async function createFromTemplate(
  tpl: Template,
  opts: Omit<CreateDatabaseOptions, 'template'> = {},
): Promise<string> {
  const template = await templateDatabase(tpl)
  // CREATE DATABASE … TEMPLATE fails while another session is connected to the template (a copy in
  // progress counts): serialise the copies of one template
  const name = databaseName(tpl.label)
  await withMaintenance(async (client) => {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [`${template}:copy`])
    try {
      const owner = opts.owner ? ` OWNER ${quoteIdent(opts.owner)}` : ''
      await client.query(`CREATE DATABASE ${quoteIdent(name)} TEMPLATE ${quoteIdent(template)}${owner}`)
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [`${template}:copy`])
    }
  })
  created.add(name)
  return name
}
