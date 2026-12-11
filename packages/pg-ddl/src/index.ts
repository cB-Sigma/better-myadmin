/**
 * Reverse-engineered DDL for PostgreSQL 15 to 19: read the catalogs into a model, write the model
 * as a script. `snapshot` then `script` for a database or some schemas; `objectScript` for the SQL
 * of one table, view, materialized view, foreign table or sequence.
 */
import type { DdlConnection } from './conn.ts'
import type { DbObject, Snapshot } from './model.ts'
import { type ScriptOptions, type ScriptResult, script, scriptWithReport } from './script.ts'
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

/** A routine or a type of a schema, by the name the catalogue lists it under. */
export interface SchemaObjectRef {
  schema: string
  /** `routine`: a function, procedure, aggregate or window function; `type`: any type or domain */
  kind: 'routine' | 'type'
  name: string
  /** pg_get_function_identity_arguments of one overload; without it, every routine of the name */
  identityArguments?: string
  /**
   * The routines by their `pg_proc` oids instead: for a caller that found them on a session whose
   * `search_path` prints argument types another way than the snapshot does (it empties the path).
   */
  oids?: readonly string[]
}

/**
 * The part of a schema snapshot that is one routine or type, as a snapshot of its own: what the
 * script writes for it (definition, owner, comment, grants) and nothing of the rest of the schema.
 * Null when the schema has no such object.
 */
export function pickSchemaObject(model: Snapshot, ref: SchemaObjectRef): Snapshot | null {
  const wanted = (o: DbObject): boolean => {
    if (o.schema !== ref.schema || o.name !== ref.name) return false
    if (ref.kind === 'type') return o.kind === 'type'
    if (ref.oids !== undefined)
      return o.kind === 'function' && ref.oids.some((oid) => o.key === `pg_proc:${oid}`)
    return (
      o.kind === 'function' &&
      (ref.identityArguments === undefined || o.identityArguments === ref.identityArguments)
    )
  }
  const objects = model.objects.filter(wanted)
  if (objects.length === 0) return null
  return { ...model, scope: 'relation', objects, skipped: [] }
}

/**
 * The statements that recreate one routine (every overload of the name unless the identity
 * arguments are given) or one type of any kind, with owner, comment and grants. Null when there is
 * none. The whole schema is read to find it: this is for a definition page, not for a loop.
 */
export async function schemaObjectScript(
  conn: DdlConnection,
  ref: SchemaObjectRef,
  options: ScriptOptions = {},
): Promise<ScriptResult | null> {
  const part = pickSchemaObject(await snapshot(conn, { schemas: [ref.schema] }), ref)
  return part === null ? null : scriptWithReport(part, options)
}
