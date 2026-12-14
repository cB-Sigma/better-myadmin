/**
 * Maintenance of a database file and of its tables (`engine.feature('maintenance')`): the checks
 * SQLite has (`integrity_check`, `quick_check`, `foreign_key_check`), which only read, and what
 * changes the file (`VACUUM`, `ANALYZE`, `REINDEX`, `PRAGMA optimize`), which is offered on a file
 * the person may write only. Each runs as one statement of the person's (worker.ts guards it), and
 * a check answers with its rows, shown as they are.
 */
import type { Cell, NativeQuery, ObjectRef, ResultItem } from '@bettermyadmin/engine-api'
import type {
  MaintenanceOperation,
  MaintenancePort,
  ResultTable,
  Session,
} from '@bettermyadmin/engine-api/server'
import { quoteSqliteName } from '@bettermyadmin/sqlite-sql'
import { SQLITE_SQL } from '../descriptor/index.ts'
import { sqliteInDatabase, sqliteRefParts } from './catalog.ts'
import { SqliteEngineError } from './errors.ts'
import { options as optionCells } from './options.ts'
import { type SqliteSession, sq } from './session.ts'

interface Target {
  session: SqliteSession
  schema: string
  /** A table or view of the schema; null for the schema (the database) as a whole. */
  object: { kind: string; name: string } | null
  /** The schema cannot be changed: the file is read-only for the person. */
  readOnly: boolean
}

function targetOf(s: Session, ref: ObjectRef): Target {
  const p = sqliteRefParts(ref)
  if (p.part !== null) throw new SqliteEngineError('not-found', 'Maintenance is of a database or a table')
  const session = sqliteInDatabase(s, p.db)
  const schema = p.schema ?? 'main'
  return {
    session,
    schema,
    object: p.kind === null || p.name === null ? null : { kind: p.kind, name: p.name },
    // only `main` is the file of the session; an attached one is read-only when it was attached so
    readOnly: session.readOnly && schema.toLowerCase() === 'main',
  }
}

interface Operation extends MaintenanceOperation {
  /** It changes the file. */
  writes: boolean
  /** Offered for the database, for a table, or both. */
  on: readonly ('database' | 'table')[]
  sql(t: Target, options: Record<string, unknown>): string
}

const MAX_ERRORS = {
  name: 'maxErrors',
  label: 'Report at most this many problems',
  type: 'integer',
  default: '100',
} as const

const schemaOf = (t: Target) => quoteSqliteName(t.schema)
const nameOf = (t: Target) => quoteSqliteName(t.object?.name ?? '')
const limitOf = (o: Record<string, unknown>) =>
  typeof o.maxErrors === 'number' && o.maxErrors > 0 ? Math.min(Math.trunc(o.maxErrors), 1_000_000) : 100

const OPERATIONS: readonly Operation[] = [
  {
    id: 'integrity_check',
    label: 'Check the integrity (integrity_check)',
    options: [MAX_ERRORS],
    writes: false,
    on: ['database', 'table'],
    sql: (t, o) =>
      t.object === null
        ? `PRAGMA ${schemaOf(t)}.integrity_check(${limitOf(o)})`
        : `PRAGMA ${schemaOf(t)}.integrity_check(${nameOf(t)})`,
  },
  {
    id: 'quick_check',
    label: 'Check quickly (quick_check)',
    options: [MAX_ERRORS],
    writes: false,
    on: ['database', 'table'],
    sql: (t, o) =>
      t.object === null
        ? `PRAGMA ${schemaOf(t)}.quick_check(${limitOf(o)})`
        : `PRAGMA ${schemaOf(t)}.quick_check(${nameOf(t)})`,
  },
  {
    id: 'foreign_key_check',
    label: 'Check the foreign keys (foreign_key_check)',
    writes: false,
    on: ['database', 'table'],
    sql: (t) =>
      t.object === null
        ? `PRAGMA ${schemaOf(t)}.foreign_key_check`
        : `PRAGMA ${schemaOf(t)}.foreign_key_check(${nameOf(t)})`,
  },
  {
    id: 'analyze',
    label: 'Analyze (ANALYZE)',
    writes: true,
    on: ['database', 'table'],
    sql: (t) => (t.object === null ? `ANALYZE ${schemaOf(t)}` : `ANALYZE ${schemaOf(t)}.${nameOf(t)}`),
  },
  {
    id: 'optimize',
    label: 'Optimize (PRAGMA optimize)',
    writes: true,
    on: ['database'],
    sql: (t) => `PRAGMA ${schemaOf(t)}.optimize`,
  },
  {
    id: 'reindex',
    label: 'Rebuild the indexes (REINDEX)',
    writes: true,
    on: ['database', 'table'],
    sql: (t) => (t.object === null ? `REINDEX ${schemaOf(t)}` : `REINDEX ${schemaOf(t)}.${nameOf(t)}`),
  },
  {
    id: 'vacuum',
    label: 'Rebuild the file and free its unused pages (VACUUM)',
    writes: true,
    on: ['database'],
    sql: (t) => `VACUUM ${schemaOf(t)}`,
  },
]

function available(t: Target): Operation[] {
  const level = t.object === null ? 'database' : 'table'
  // a view has nothing of its own to check or rebuild
  if (t.object !== null && t.object.kind !== 'table') return []
  return OPERATIONS.filter((o) => o.on.includes(level) && !(o.writes && t.readOnly))
}

function chosen(s: Session, ref: ObjectRef, id: string, options?: Readonly<Record<string, Cell>>) {
  const t = targetOf(s, ref)
  const op = available(t).find((o) => o.id === id)
  if (op === undefined) {
    const known = OPERATIONS.some((o) => o.id === id)
    throw new SqliteEngineError(
      known ? 'permission' : 'not-found',
      known
        ? t.readOnly
          ? `"${id}" changes the file, which is read-only for you`
          : `"${id}" does not apply here`
        : `There is no maintenance operation "${id}"`,
    )
  }
  const values = optionCells.readOptions(op.options ?? [], options)
  return { t, op, query: { language: SQLITE_SQL, text: op.sql(t, values) } satisfies NativeQuery }
}

/** The rows of a statement of the engine's own, as a table. */
async function table(s: SqliteSession, text: string, params: Cell[]): Promise<ResultTable> {
  const out: ResultTable = { columns: [], rows: [] }
  for await (const item of s.execute({ language: SQLITE_SQL, text, params }, { label: 'maintenance' })) {
    if (item.kind === 'columns') out.columns = item.columns
    else if (item.kind === 'rows') out.rows.push(...item.rows)
    else if (item.kind === 'error') throw new SqliteEngineError(item.error.kind, item.error.message)
  }
  return out
}

export function createSqliteMaintenancePort(): MaintenancePort {
  return {
    async operations(s, ref) {
      return available(targetOf(s, ref)).map((o) => ({
        id: o.id,
        label: o.label,
        ...(o.options !== undefined ? { options: o.options.map((x) => ({ ...x })) } : {}),
      }))
    },

    statement: (s, ref, id, options) => chosen(s, ref, id, options).query,

    async *run(s, ref, id, options): AsyncIterable<ResultItem> {
      const { t, query } = chosen(s, ref, id, options)
      if (id === 'vacuum' && t.session.conn.inTransaction)
        throw new SqliteEngineError('other', 'VACUUM cannot run inside a transaction')
      yield* t.session.execute(query, { label: 'maintenance' })
    },

    /** Every table of the schema: its size and pages, and the size of its indexes (from `dbstat`). */
    async overview(s, scope) {
      const t = targetOf(s, scope)
      const q = quoteSqliteName(t.schema)
      return table(
        t.session,
        `WITH sizes AS (SELECT name, pgsize AS bytes, pageno AS pages FROM dbstat(?1, 1))
SELECT l.name AS "Table", l.type AS "Type",
  coalesce(z.bytes, 0) AS "Data (bytes)",
  coalesce((SELECT sum(x.bytes) FROM sizes x JOIN ${q}.sqlite_schema i ON i.name = x.name
    WHERE i.type = 'index' AND i.tbl_name = l.name), 0) AS "Indexes (bytes)",
  coalesce(z.pages, 0) AS "Pages"
FROM pragma_table_list l LEFT JOIN sizes z ON z.name = l.name
WHERE lower(l.schema) = lower(?1) AND l.type IN ('table', 'virtual') AND l.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
ORDER BY l.name`,
        [t.schema],
      )
    },
  }
}
