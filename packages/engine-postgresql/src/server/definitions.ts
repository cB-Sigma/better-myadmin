import type { ObjectRef, PropertySpec } from '@bettermyadmin/engine-api'
import type { DefinitionsPort, Session } from '@bettermyadmin/engine-api/server'
import {
  MIN_VERSION as DDL_MIN_VERSION,
  type ScriptOptions,
  schemaObjectScript,
  scriptWithReport,
  snapshot,
} from '@bettermyadmin/pg-ddl'
import { PG_SQL } from '../descriptor/index.ts'
import { address, relation } from './catalog.ts'
import { PgEngineError } from './errors.ts'
import { type PgSession, pg } from './session.ts'

/**
 * Reverse-engineered definitions (`engine.feature('definitions')`, capability
 * `structure.definitions`), reconstructed from the catalogue by packages/pg-ddl. The engine has them
 * long before it has a `ddl` port.
 */

export interface DefinitionOptions extends ScriptOptions {}
export interface Definition {
  /** The statements, as one script. */
  sql: string
  /** What could not be written as it is in the source. */
  warnings: string[]
}

const RELATION_KINDS = new Set(['table', 'view', 'matview', 'foreign-table', 'sequence'])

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
  if (a.kind === 'function' || a.kind === 'procedure' || a.kind === 'type') {
    // a routine is listed as `name(identity arguments)`; a bare name means every overload
    const open = a.kind === 'type' ? -1 : a.name.indexOf('(')
    const name = open < 0 ? a.name : a.name.slice(0, open)
    const args = open < 0 || !a.name.endsWith(')') ? undefined : a.name.slice(open + 1, -1)
    const found = await schemaObjectScript(
      conn,
      {
        schema: a.schema,
        kind: a.kind === 'type' ? 'type' : 'routine',
        name,
        ...(args !== undefined ? { identityArguments: args } : {}),
      },
      options,
    )
    if (found === null) {
      throw new PgEngineError('not-found', `There is no ${a.kind} "${a.schema}"."${a.name}"`, {
        sqlState: a.kind === 'type' ? '42704' : '42883',
      })
    }
    return found
  }
  if (!RELATION_KINDS.has(a.kind ?? '')) {
    throw new PgEngineError('other', `A ${a.kind} has no definition of its own`)
  }
  // the kind of the reference must be the relation's: a table is not answered under /views/
  const rel = await relation(s, ref)
  return scriptWithReport(await snapshot(conn, { relation: { schema: rel.schema, name: rel.name } }), options)
}

const SWITCHES: readonly PropertySpec[] = [
  { name: 'drop', label: 'DROP statements first', type: 'boolean' },
  { name: 'ifNotExists', label: 'IF NOT EXISTS', type: 'boolean' },
  { name: 'owner', label: 'Owners', type: 'boolean', default: 'true' },
  { name: 'privileges', label: 'Privileges', type: 'boolean', default: 'true' },
  { name: 'comments', label: 'Comments', type: 'boolean', default: 'true' },
]

export function createDefinitionsPort(): DefinitionsPort {
  return {
    options: () => [...SWITCHES],
    async definition(s, ref, options = {}) {
      const d = await definition(s, ref, options as DefinitionOptions)
      return { query: { language: PG_SQL, text: d.sql }, warnings: d.warnings }
    },
  }
}
