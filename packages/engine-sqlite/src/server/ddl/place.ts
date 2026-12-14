/** Where a reference of the `ddl` port points, and the refusal of a connection that cannot write. */
import type { NativeQuery, ObjectRef } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { SQLITE_SQL } from '../../descriptor/index.ts'
import { schemasOf } from '../catalog.ts'
import { SqliteEngineError } from '../errors.ts'
import { type SqliteSession, sq } from '../session.ts'
import { refuseChange } from './table.ts'

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

export const sqliteQueries = (texts: readonly string[]): NativeQuery[] =>
  texts.map((sql) => ({ language: SQLITE_SQL, text: sql }))

/** Refuses a change on a connection that cannot write: the file's rule, or the file itself, says so. */
export function writable(session: Session): SqliteSession {
  const s = sq(session)
  if (s.readOnly)
    throw new SqliteEngineError('permission', 'The database is open read-only: nothing of it can be changed')
  return s
}

// ── Where an object is ──────────────────────────────────────────────────────────────────────────

export interface Place {
  schema: string
  /** The table or view: the object itself, or what a constraint, index or trigger belongs to. */
  on: { kind: 'table' | 'view'; name: string } | null
  part: { kind: 'constraint' | 'index' | 'trigger'; name: string } | null
}

export async function placeOf(s: SqliteSession, ref: ObjectRef, leaf = true): Promise<Place> {
  if (ref.server !== s.server.index) refuseChange('The reference belongs to another server', 'not-found')
  const [d, sc, o, p, ...rest] = ref.path
  if (d?.kind !== 'database' || sc?.kind !== 'schema' || rest.length > 0)
    return refuseChange('An object is addressed as database, schema, table', 'not-found')
  if (d.name !== s.database)
    refuseChange(`The session is in "${s.database ?? ''}", not in "${d.name}"`, 'not-found')
  const schema =
    (await schemasOf(s)).find((n) => same(n, sc.name)) ??
    refuseChange(`There is no schema "${sc.name}"`, 'not-found')
  if (o !== undefined && o.kind !== 'table' && o.kind !== 'view')
    return refuseChange(`A ${o.kind} is no object of a schema`, 'not-found')
  if (p !== undefined && p.kind !== 'constraint' && p.kind !== 'index' && p.kind !== 'trigger')
    return refuseChange(`A ${p.kind} is no part of a table`, 'not-found')
  if (leaf && o === undefined) return refuseChange('Not an object', 'not-found')
  return {
    schema,
    on: o === undefined ? null : { kind: o.kind as 'table' | 'view', name: o.name },
    part: p === undefined ? null : { kind: p.kind as 'constraint' | 'index' | 'trigger', name: p.name },
  }
}
