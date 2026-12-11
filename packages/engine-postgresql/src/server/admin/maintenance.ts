/**
 * Table maintenance (`engine.feature('maintenance')`). VACUUM, REINDEX CONCURRENTLY and CLUSTER of
 * a whole database cannot run inside a transaction block: each is sent alone, and a session that is
 * inside a transaction is refused before the server refuses it.
 */
import type { ObjectRef, ResultItem } from '@bettermyadmin/engine-api'
import type { MaintenancePort, Session } from '@bettermyadmin/engine-api/server'
import { PG_SQL } from '../../descriptor/index.ts'
import { address } from '../catalog.ts'
import { PgEngineError } from '../errors.ts'
import { type PgSession, pg } from '../session.ts'
import {
  type AnalyzeOptions,
  type ReindexOptions,
  type ReindexTarget,
  type TableTarget,
  type VacuumOptions,
  analyzeSql,
  clusterSql,
  reindexSql,
  vacuumSql,
} from './maintenance-sql.ts'
import { type AdminTable, adminTable, run } from './run.ts'

export type MaintenanceCommand =
  | { command: 'vacuum'; target: TableTarget | null; options?: VacuumOptions }
  | { command: 'analyze'; target: TableTarget | null; options?: AnalyzeOptions }
  | { command: 'reindex'; target: ReindexTarget; options?: ReindexOptions }
  | { command: 'cluster'; target: { schema: string; name: string; index?: string }; verbose?: boolean }

export interface PgMaintenancePort extends MaintenancePort {
  /** The statement of a command, for a preview. */
  statement(s: Session, command: MaintenanceCommand): string
  /** Runs a command; with VERBOSE its progress arrives as notices. */
  execute(s: Session, command: MaintenanceCommand): AsyncIterable<ResultItem>
  /**
   * Size, row estimates and the last maintenance of each table and materialised view the role can
   * see; `schema` null is every schema but the system's.
   */
  tables(s: Session, schema: string | null): Promise<AdminTable>
  /** Size, use and validity of the indexes of a table. */
  indexes(s: Session, schema: string, table: string): Promise<AdminTable>
}

const TABLES = `
SELECT n.nspname AS schema, c.relname AS name,
       CASE c.relkind WHEN 'm' THEN 'matview' WHEN 'p' THEN 'partitioned' ELSE 'table' END AS kind,
       pg_catalog.pg_total_relation_size(c.oid) AS total_bytes,
       pg_catalog.pg_table_size(c.oid) AS table_bytes,
       pg_catalog.pg_indexes_size(c.oid) AS index_bytes,
       c.reltuples::pg_catalog.int8 AS estimated_rows,
       st.n_live_tup AS live_rows, st.n_dead_tup AS dead_rows,
       st.n_mod_since_analyze AS changed_since_analyze,
       st.last_vacuum, st.last_autovacuum, st.last_analyze, st.last_autoanalyze,
       st.vacuum_count, st.autovacuum_count, st.analyze_count, st.autoanalyze_count,
       CASE WHEN c.relkind <> 'p' THEN pg_catalog.age(c.relfrozenxid) END AS xid_age,
       coalesce((SELECT o.option_value::pg_catalog.bool
                   FROM pg_catalog.pg_options_to_table(c.reloptions) o
                  WHERE o.option_name = 'autovacuum_enabled'), true)
         AND pg_catalog.current_setting('autovacuum')::pg_catalog.bool AS autovacuum
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_catalog.pg_stat_all_tables st ON st.relid = c.oid
 WHERE c.relkind IN ('r', 'm', 'p')
   AND CASE WHEN $1::pg_catalog.name IS NULL
            THEN n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname OPERATOR(pg_catalog.!~) '^pg_toast'
            ELSE n.nspname = $1::pg_catalog.name END
   AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
 ORDER BY 1, 2`

const INDEXES = `
SELECT ic.relname AS name, am.amname AS method,
       pg_catalog.pg_relation_size(ic.oid) AS bytes,
       i.indisunique AS "unique", i.indisprimary AS "primary", i.indisvalid AS valid,
       i.indisready AS ready, i.indisclustered AS clustered,
       st.idx_scan AS scans, st.idx_tup_read AS tuples_read, st.idx_tup_fetch AS tuples_fetched,
       pg_catalog.pg_get_indexdef(i.indexrelid) AS definition
  FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
  JOIN pg_catalog.pg_class c ON c.oid = i.indrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_catalog.pg_am am ON am.oid = ic.relam
  LEFT JOIN pg_catalog.pg_stat_all_indexes st ON st.indexrelid = i.indexrelid
 WHERE n.nspname = $1::pg_catalog.name AND c.relname = $2::pg_catalog.name
 ORDER BY 1`

function build(s: PgSession, c: MaintenanceCommand): string {
  const v = s.identity.versionInt
  try {
    switch (c.command) {
      case 'vacuum':
        return vacuumSql(c.target, c.options ?? {}, v)
      case 'analyze':
        return analyzeSql(c.target, c.options ?? {}, v)
      case 'reindex':
        return reindexSql(c.target, c.options ?? {}, v)
      case 'cluster':
        return clusterSql(c.target, c.verbose === true ? { verbose: true } : {}, v)
    }
  } catch (e) {
    if (e instanceof RangeError) throw new PgEngineError('other', e.message)
    throw e
  }
}

/** ANALYZE, plain REINDEX and CLUSTER of one table may run in a transaction; the rest may not. */
function standalone(c: MaintenanceCommand): boolean {
  if (c.command === 'vacuum') return true
  if (c.command === 'reindex') {
    return c.options?.concurrently === true || c.target.kind === 'database' || c.target.kind === 'system'
  }
  return false
}

interface Operation {
  id: string
  label: string
  command: MaintenanceCommand
}

async function operationsOf(s: PgSession, ref: ObjectRef): Promise<Operation[]> {
  const a = address(s, ref)
  if (a.schema === null) {
    return [
      { id: 'vacuum', label: 'VACUUM', command: { command: 'vacuum', target: null } },
      {
        id: 'vacuum-analyze',
        label: 'VACUUM (ANALYZE)',
        command: { command: 'vacuum', target: null, options: { analyze: true } },
      },
      { id: 'analyze', label: 'ANALYZE', command: { command: 'analyze', target: null } },
      {
        id: 'reindex',
        label: 'REINDEX DATABASE',
        command: { command: 'reindex', target: { kind: 'database', name: s.database } },
      },
    ]
  }
  if (a.kind === null || a.name === null) {
    return [
      {
        id: 'reindex',
        label: 'REINDEX SCHEMA',
        command: { command: 'reindex', target: { kind: 'schema', name: a.schema } },
      },
      {
        id: 'reindex-concurrently',
        label: 'REINDEX SCHEMA CONCURRENTLY',
        command: {
          command: 'reindex',
          target: { kind: 'schema', name: a.schema },
          options: { concurrently: true },
        },
      },
    ]
  }
  const target = { schema: a.schema, name: a.name }
  if (a.subKind === 'index' && a.subName !== null) {
    const index: ReindexTarget = { kind: 'index', schema: a.schema, name: a.subName }
    return [
      { id: 'reindex', label: 'REINDEX INDEX', command: { command: 'reindex', target: index } },
      {
        id: 'reindex-concurrently',
        label: 'REINDEX INDEX CONCURRENTLY',
        command: { command: 'reindex', target: index, options: { concurrently: true } },
      },
      {
        id: 'cluster',
        label: 'CLUSTER',
        command: { command: 'cluster', target: { ...target, index: a.subName } },
      },
    ]
  }
  if (a.subKind !== null) return []
  const analyze: Operation = { id: 'analyze', label: 'ANALYZE', command: { command: 'analyze', target } }
  if (a.kind === 'foreign-table') return [analyze]
  if (a.kind !== 'table' && a.kind !== 'matview') return []
  const table: ReindexTarget = { kind: 'table', ...target }
  const ops: Operation[] = [
    { id: 'vacuum', label: 'VACUUM', command: { command: 'vacuum', target } },
    {
      id: 'vacuum-analyze',
      label: 'VACUUM (ANALYZE)',
      command: { command: 'vacuum', target, options: { analyze: true } },
    },
    {
      id: 'vacuum-full',
      label: 'VACUUM (FULL)',
      command: { command: 'vacuum', target, options: { full: true } },
    },
    {
      id: 'vacuum-freeze',
      label: 'VACUUM (FREEZE)',
      command: { command: 'vacuum', target, options: { freeze: true } },
    },
    analyze,
    { id: 'reindex', label: 'REINDEX TABLE', command: { command: 'reindex', target: table } },
    {
      id: 'reindex-concurrently',
      label: 'REINDEX TABLE CONCURRENTLY',
      command: { command: 'reindex', target: table, options: { concurrently: true } },
    },
  ]
  // CLUSTER without an index repeats the last one: offered only when there is one
  const clustered = await run(
    s,
    `SELECT 1 FROM pg_catalog.pg_index i
       JOIN pg_catalog.pg_class c ON c.oid = i.indrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1::pg_catalog.name AND c.relname = $2::pg_catalog.name AND i.indisclustered`,
    [a.schema, a.name],
    'maintenance',
  )
  if (clustered.rows.length > 0)
    ops.push({ id: 'cluster', label: 'CLUSTER', command: { command: 'cluster', target } })
  return ops
}

export function createMaintenancePort(): PgMaintenancePort {
  async function* execute(session: Session, command: MaintenanceCommand): AsyncIterable<ResultItem> {
    const s = pg(session)
    const text = build(s, command)
    if (standalone(command) && s.txStatus !== 'I') {
      yield {
        kind: 'error',
        error: new PgEngineError('other', `${text.split(' ')[0]} cannot run inside a transaction block`, {
          statement: text,
          sqlState: '25001',
        }).engineError,
      }
      return
    }
    yield* s.execute({ language: PG_SQL, text }, { label: 'maintenance' })
  }

  return {
    async operations(s, ref) {
      return (await operationsOf(pg(s), ref)).map(({ id, label }) => ({ id, label }))
    },
    async *run(s, ref, id) {
      const op = (await operationsOf(pg(s), ref)).find((o) => o.id === id)
      if (op === undefined) {
        yield {
          kind: 'error',
          error: new PgEngineError('other', `This object has no maintenance operation "${id}"`).engineError,
        }
        return
      }
      yield* execute(s, op.command)
    },
    statement: (s, command) => build(pg(s), command),
    execute,
    tables: (s, schema) => adminTable(s, TABLES, [schema], 'maintenance'),
    indexes: (s, schema, name) => adminTable(s, INDEXES, [schema, name], 'maintenance'),
  }
}
