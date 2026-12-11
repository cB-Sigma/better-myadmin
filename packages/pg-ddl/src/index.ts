/**
 * Reverse-engineered DDL for PostgreSQL 15 to 19: read the catalogs into a model, write the model
 * as a script. `snapshot` then `script` for a database or some schemas; `objectScript` for the SQL
 * of one table, view, materialized view, foreign table or sequence.
 */
import type { DdlConnection } from './conn.ts'
import { type ScriptOptions, script } from './script.ts'
import { type RelationRef, snapshot } from './snapshot.ts'

export type { DdlConnection } from './conn.ts'
export { MIN_VERSION, PgVersion } from './conn.ts'
export type * from './model.ts'
export { aclStatements, type AclOptions } from './acl.ts'
export { topoSort, type OrderNode, type CycleBreaker } from './order.ts'
export { script, scriptWithReport, type ScriptOptions, type ScriptResult } from './script.ts'
export { snapshot, type SnapshotOptions, type SnapshotScope, type RelationRef } from './snapshot.ts'

/** The statements that recreate one relation with its indexes, constraints, triggers, comments and grants. */
export async function objectScript(
  conn: DdlConnection,
  ref: RelationRef,
  options: ScriptOptions = {},
): Promise<string> {
  return script(await snapshot(conn, { relation: { schema: ref.schema, name: ref.name } }), options)
}
