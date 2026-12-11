/**
 * What the oracle tests share: a catalog connection over the test client, and the double restore
 * (the script of a database loaded into an empty one, both then dumped by the server's pg_dump).
 */
import { connect, rawQuery } from '../../../tests/pg/support/client.ts'
import { createDatabase } from '../../../tests/pg/support/database.ts'
import { psql } from '../../../tests/pg/support/docker.ts'
import {
  type DdlConnection,
  type RelationRef,
  type ScriptOptions,
  type Snapshot,
  type SnapshotScope,
  type SchemaObjectRef,
  objectScript,
  schemaObjectScript,
  scriptWithReport,
  snapshot,
} from '../src/index.ts'

export async function withConnection<T>(
  database: string,
  fn: (conn: DdlConnection) => Promise<T>,
): Promise<T> {
  const client = await connect({ database, role: 'super' })
  try {
    return await fn({ query: async (text, values) => (await rawQuery(client, text, values)).rows })
  } finally {
    await client.end()
  }
}

export const snapshotOf = (database: string, scope: SnapshotScope = {}): Promise<Snapshot> =>
  withConnection(database, (conn) => snapshot(conn, scope))

export const objectScriptOf = (
  database: string,
  ref: RelationRef,
  options: ScriptOptions = {},
): Promise<string> => withConnection(database, (conn) => objectScript(conn, ref, options))

export const schemaObjectScriptOf = (
  database: string,
  ref: SchemaObjectRef,
  options: ScriptOptions = {},
): Promise<string | null> =>
  withConnection(database, async (conn) => (await schemaObjectScript(conn, ref, options))?.sql ?? null)

export interface Restored {
  /** the new database */
  database: string
  /** the script that was loaded into it */
  sql: string
  warnings: string[]
  model: Snapshot
}

/** The source's script, loaded with psql (stopping at the first error) into a database made for it. */
export async function restore(source: string, options: ScriptOptions = {}): Promise<Restored> {
  const model = await snapshotOf(source)
  const { sql, warnings } = scriptWithReport(model, options)
  const database = await createDatabase('ddl_restore')
  await psql(database, sql)
  return { database, sql, warnings, model }
}
