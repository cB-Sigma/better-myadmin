/**
 * What the oracle tests share: connections, the server's own pg_dump as the judge of whether two
 * databases are the same (schema, rows, sequence positions), and per-table checksums.
 */
import { connect, rawQuery } from '../../../tests/pg/support/client.ts'
import { createDatabase } from '../../../tests/pg/support/database.ts'
import { pgDump, psql } from '../../../tests/pg/support/docker.ts'
import { normaliseDump } from '../../../tests/pg/support/dump.ts'
import {
  type DumpConnection,
  type DumpOptions,
  type LoadOptions,
  type LoadResult,
  dumpToString,
  load,
  pgConnection,
} from '../src/index.ts'

export async function withConnection<T>(
  database: string,
  fn: (conn: DumpConnection) => Promise<T>,
): Promise<T> {
  const client = await connect({ database, role: 'super' })
  try {
    return await fn(pgConnection(client))
  } finally {
    await client.end()
  }
}

export const dumpOf = (database: string, options: DumpOptions = {}): Promise<string> =>
  withConnection(database, (conn) => dumpToString(conn, options))

export const loadInto = (database: string, script: string, options: LoadOptions = {}): Promise<LoadResult> =>
  withConnection(database, (conn) => load(conn, script, options))

/** A new empty database with the script loaded by the server's psql, stopping at the first error. */
export async function restoredWithPsql(script: string): Promise<string> {
  const database = await createDatabase('dump_psql')
  await psql(database, script)
  return database
}

/** A new empty database with the script loaded by this package. */
export async function restoredWithLoad(script: string, options: LoadOptions = {}): Promise<string> {
  const database = await createDatabase('dump_load')
  await loadInto(database, script, options)
  return database
}

/** The server's pg_dump of everything: schema, owners, privileges, rows and sequence positions. */
export const serverDump = async (database: string, args: string[] = []): Promise<string> =>
  normaliseDump(await pgDump(database, args))

/** `schema.table` → `rows:md5` of the rows as text, in a fixed order. */
export async function checksums(database: string): Promise<Record<string, string>> {
  const client = await connect({ database, role: 'super' })
  try {
    const tables = await rawQuery(
      client,
      `SELECT pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(c.relname), c.relkind::text
         FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE (c.relkind = 'r' OR (c.relkind = 'm' AND c.relispopulated))
          AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
        ORDER BY 1`,
    )
    const out: Record<string, string> = {}
    for (const [name, kind] of tables.rows) {
      const r = await rawQuery(
        client,
        `SELECT count(*)::text || ':' || md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t::text COLLATE "C"), ''))
           FROM ${kind === 'r' ? 'ONLY ' : ''}${name} t`,
      )
      out[name as string] = r.rows[0]?.[0] ?? ''
    }
    return out
  } finally {
    await client.end()
  }
}
