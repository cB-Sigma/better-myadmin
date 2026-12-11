import {
  type Cell,
  type ColumnMeta,
  type ObjectRef,
  type RecordId,
  isBinaryCell,
  refKey,
} from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import {
  MIN_VERSION as DDL_MIN_VERSION,
  type ScriptOptions,
  scriptWithReport,
  snapshot,
} from '@bettermyadmin/pg-ddl'
import { address, relation } from './catalog.ts'
import { planRelation } from './data.ts'
import { PgEngineError } from './errors.ts'
import { keyId } from './identity.ts'
import { type PgSession, pg } from './session.ts'

/**
 * What the application needs of this engine and the ports of packages/engine-api do not carry yet
 * (docs/architecture/18-multi-engine.md, interface revisions): reverse-engineered definitions
 * without the whole `ddl` port, the identity of the rows of a query result, and whether the
 * connection's role is a superuser (`AllowRoot`). The registry of the application wires them; they
 * become members of the ports when the interfaces are revised.
 */

export interface DefinitionOptions extends ScriptOptions {}
export interface Definition {
  /** The statements, as one script. */
  sql: string
  /** What could not be written as it is in the source. */
  warnings: string[]
}

const ddlConnection = (s: PgSession) => ({
  query: (text: string, values: Array<string | null> = []) => s.rows(text, values, 'definition'),
})

function checkVersion(s: PgSession): void {
  if (s.identity.versionInt < DDL_MIN_VERSION) {
    throw new PgEngineError(
      'other',
      `Definitions are written for PostgreSQL 15 and later; this server is ${s.identity.version}`,
    )
  }
}

/**
 * The statements that recreate what a reference names: a relation or sequence with what hangs on
 * it (indexes, constraints, triggers, comments, grants), a schema with everything in it, or the
 * whole database of the session. Reconstructed from the catalogue by packages/pg-ddl.
 */
export async function definition(
  session: Session,
  ref: ObjectRef,
  options: DefinitionOptions = {},
): Promise<Definition> {
  const s = pg(session)
  checkVersion(s)
  const a = address(s, ref)
  if (a.database === null)
    throw new PgEngineError('other', 'A definition is of a database, a schema or a relation')
  if (a.subKind !== null)
    throw new PgEngineError('other', 'A part of a relation has no definition of its own')
  const conn = ddlConnection(s)
  if (a.schema === null) return scriptWithReport(await snapshot(conn), options)
  if (a.name === null) {
    const exists = await s.value(
      'SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1::pg_catalog.name',
      [a.schema],
      'definition',
    )
    if (exists === null) {
      throw new PgEngineError('not-found', `There is no schema "${a.schema}"`, { sqlState: '3F000' })
    }
    return scriptWithReport(await snapshot(conn, { schemas: [a.schema] }), options)
  }
  // the kind of the reference must be the relation's: a table is not answered under /views/
  const rel = await relation(s, ref)
  return scriptWithReport(await snapshot(conn, { relation: { schema: rel.schema, name: rel.name } }), options)
}

/** Whether the role the session runs as is a superuser. */
export async function isSuperuser(session: Session): Promise<boolean> {
  const v = await pg(session).value(
    'SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER',
    [],
    'superuser',
  )
  return v === 't'
}

/** The role the session runs as. */
export async function currentRole(session: Session): Promise<string> {
  return (await pg(session).value('SELECT CURRENT_USER', [], 'current user')) ?? ''
}

const keyText = (cell: Cell | undefined): string | null => {
  if (cell === undefined || cell === null) return null
  if (typeof cell === 'string') return cell
  // a bytea key: the hex form the server reads back
  if (isBinaryCell(cell)) return `\\x${Buffer.from(cell.b64, 'base64').toString('hex')}`
  return null
}

/**
 * The identity of each row of a query result as a record of `container`, when the columns of the
 * container's addressing key are all among the result's columns; null for a row (or for all of
 * them) that cannot be addressed that way. A keyless table's rows are addressed by their place and
 * a digest of the whole row, which a query result does not carry: they are not identified.
 */
export async function identifyRows(
  session: Session,
  container: ObjectRef,
  columns: readonly ColumnMeta[],
  rows: readonly (readonly Cell[])[],
): Promise<(RecordId | null)[]> {
  const none = rows.map(() => null)
  const plan = await planRelation(pg(session), container)
  if (plan.identity.kind !== 'key') return none
  const want = refKey(container)
  const at = plan.identity.columns.map((name) =>
    columns.findIndex(
      (c) => c.source !== null && c.source.field === name && refKey(c.source.container) === want,
    ),
  )
  if (at.some((i) => i < 0)) return none
  return rows.map((row) => {
    const values = at.map((i) => keyText(row[i]))
    return values.every((v) => v !== null) ? keyId(values as string[]) : null
  })
}
