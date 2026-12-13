/**
 * Server statistics (`engine.feature('status')`): the cumulative statistics views, under names that
 * do not change between versions. A value is the server's text.
 *
 *   server.*          version, start time, connections, recovery
 *   database.*        pg_stat_database of the connection's database
 *   cluster.*         the sums over all databases
 *   bgwriter.*        pg_stat_bgwriter
 *   checkpointer.*    pg_stat_checkpointer (17), or the checkpoint columns of pg_stat_bgwriter
 *   wal.*             pg_stat_wal
 *   archiver.*        pg_stat_archiver
 *   io.<object>.<context>.*   pg_stat_io summed over backend types (16)
 *   locks.*           locks held and waited for (pg_locks)
 *   replication.*     standbys and the largest replay lag in seconds (pg_stat_replication), and on
 *                     a standby its own lag behind the primary
 *
 * The monitor's charts and the advisor are in ./advisor.ts.
 */
import type { Session, StatusPort, StatusSnapshot } from '@bettermyadmin/engine-api/server'
import { quoteIdentAlways as ident } from '@bettermyadmin/pg-sql'
import { PgEngineError } from '../errors.ts'
import { pg } from '../session.ts'
import { atLeast, major } from '../version.ts'
import { evaluate, readFacts, statusCharts } from './advisor.ts'
import { type AdminTable, type TextRecord, adminTable, records, run } from './run.ts'

/** The columns of the statement statistics a list can be ordered by. */
export const STATEMENT_ORDERS = [
  'total_exec_time',
  'mean_exec_time',
  'calls',
  'rows',
  'shared_blks_read',
] as const
export type StatementOrder = (typeof STATEMENT_ORDERS)[number]

export interface PgStatusPort extends Required<StatusPort> {
  /** One row per database from pg_stat_database, with its size where the role may read it. */
  databases(s: Session): Promise<AdminTable>
  /** The most expensive statements from pg_stat_statements; null when the extension is not usable. */
  statements(s: Session, opts?: { orderBy?: StatementOrder; limit?: number }): Promise<AdminTable | null>
}

/** Where the checkpoint columns of pg_stat_bgwriter went in 17, by their old names. */
const CHECKPOINTER_BEFORE_17: Record<string, string> = {
  checkpoints_timed: 'num_timed',
  checkpoints_req: 'num_requested',
  checkpoint_write_time: 'write_time',
  checkpoint_sync_time: 'sync_time',
  buffers_checkpoint: 'buffers_written',
}

function put(
  values: Record<string, string>,
  prefix: string,
  row: TextRecord | undefined,
  skip: readonly string[] = [],
) {
  if (row === undefined) return
  for (const [key, value] of Object.entries(row)) {
    if (value !== null && !skip.includes(key)) values[`${prefix}.${key}`] = value
  }
}

const SERVER = `
SELECT pg_catalog.current_setting('server_version') AS version,
       pg_catalog.to_char(pg_catalog.pg_postmaster_start_time() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
       pg_catalog.pg_is_in_recovery() AS in_recovery,
       pg_catalog.current_setting('max_connections') AS max_connections,
       (SELECT pg_catalog.count(*) FROM pg_catalog.pg_stat_activity) AS backends,
       (SELECT pg_catalog.count(*) FROM pg_catalog.pg_stat_activity a WHERE a.backend_type = 'client backend') AS connections,
       (SELECT pg_catalog.count(*) FROM pg_catalog.pg_stat_activity a WHERE a.state = 'active') AS active,
       (SELECT pg_catalog.count(*) FROM pg_catalog.pg_stat_activity a WHERE a.state LIKE 'idle in transaction%') AS idle_in_transaction,
       (SELECT pg_catalog.count(*) FROM pg_catalog.pg_stat_activity a WHERE a.wait_event_type = 'Lock') AS waiting_for_lock`

const SUMMED = [
  'numbackends',
  'xact_commit',
  'xact_rollback',
  'blks_read',
  'blks_hit',
  'tup_returned',
  'tup_fetched',
  'tup_inserted',
  'tup_updated',
  'tup_deleted',
  'conflicts',
  'temp_files',
  'temp_bytes',
  'deadlocks',
]
const CLUSTER = `SELECT ${SUMMED.map((c) => `pg_catalog.sum(d.${c})::pg_catalog.text AS ${c}`).join(', ')}
  FROM pg_catalog.pg_stat_database d`

const IO = `
SELECT i.object, i.context,
       pg_catalog.sum(i.reads) AS reads, pg_catalog.sum(i.writes) AS writes,
       pg_catalog.sum(i.extends) AS extends, pg_catalog.sum(i.hits) AS hits,
       pg_catalog.sum(i.evictions) AS evictions, pg_catalog.sum(i.reuses) AS reuses,
       pg_catalog.sum(i.fsyncs) AS fsyncs
  FROM pg_catalog.pg_stat_io i
 GROUP BY i.object, i.context
 ORDER BY 1, 2`

/** pg_database_size needs CONNECT on the database (or pg_read_all_stats): null where it is refused. */
const DATABASES = `
SELECT d.datname AS database, d.numbackends, d.xact_commit, d.xact_rollback, d.blks_read, d.blks_hit,
       d.tup_returned, d.tup_fetched, d.tup_inserted, d.tup_updated, d.tup_deleted,
       d.conflicts, d.temp_files, d.temp_bytes, d.deadlocks, d.stats_reset,
       CASE WHEN pg_catalog.has_database_privilege(d.datid, 'CONNECT')
              OR pg_catalog.pg_has_role('pg_read_all_stats', 'USAGE')
            THEN pg_catalog.pg_database_size(d.datid) END AS size
  FROM pg_catalog.pg_stat_database d
 WHERE d.datname IS NOT NULL
 ORDER BY d.datname`

const LOCKS = `
SELECT pg_catalog.count(*) FILTER (WHERE l.granted)::pg_catalog.text AS granted,
       pg_catalog.count(*) FILTER (WHERE NOT l.granted)::pg_catalog.text AS waiting
  FROM pg_catalog.pg_locks l`

const REPLICATION = `
SELECT (SELECT pg_catalog.count(*) FROM pg_catalog.pg_stat_replication)::pg_catalog.text AS standbys,
       (SELECT pg_catalog.max(EXTRACT(EPOCH FROM r.replay_lag)) FROM pg_catalog.pg_stat_replication r)::pg_catalog.text AS max_replay_lag,
       CASE WHEN pg_catalog.pg_is_in_recovery()
            THEN EXTRACT(EPOCH FROM pg_catalog.now() - pg_catalog.pg_last_xact_replay_timestamp())::pg_catalog.text END AS receive_lag`

async function one(s: Session, text: string, label: string): Promise<TextRecord | undefined> {
  return records(await run(s, text, [], label))[0]
}

export function createStatusPort(): PgStatusPort {
  return {
    statementOrders: STATEMENT_ORDERS,
    async snapshot(session): Promise<StatusSnapshot> {
      const s = pg(session)
      const v = s.identity
      const values: Record<string, string> = {}
      const server = await one(s, SERVER, 'status')
      put(values, 'server', server, ['started_at'])
      put(
        values,
        'database',
        await one(
          s,
          'SELECT d.* FROM pg_catalog.pg_stat_database d WHERE d.datname = pg_catalog.current_database()',
          'status',
        ),
        ['datid'],
      )
      put(values, 'cluster', await one(s, CLUSTER, 'status'))
      const bgwriter = await one(s, 'SELECT b.* FROM pg_catalog.pg_stat_bgwriter b', 'status')
      if (atLeast(v, major(17))) {
        put(values, 'bgwriter', bgwriter)
        put(
          values,
          'checkpointer',
          await one(s, 'SELECT c.* FROM pg_catalog.pg_stat_checkpointer c', 'status'),
        )
      } else if (bgwriter !== undefined) {
        for (const [key, value] of Object.entries(bgwriter)) {
          if (value === null) continue
          const moved = CHECKPOINTER_BEFORE_17[key]
          values[moved !== undefined ? `checkpointer.${moved}` : `bgwriter.${key}`] = value
        }
        // one reset time for both before the views were split
        if (bgwriter.stats_reset != null) values['checkpointer.stats_reset'] = bgwriter.stats_reset
      }
      if (atLeast(v, major(14)))
        put(values, 'wal', await one(s, 'SELECT w.* FROM pg_catalog.pg_stat_wal w', 'status'))
      put(values, 'archiver', await one(s, 'SELECT a.* FROM pg_catalog.pg_stat_archiver a', 'status'))
      if (atLeast(v, major(16))) {
        for (const row of records(await run(s, IO, [], 'status'))) {
          const { object, context, ...counters } = row
          put(
            values,
            `io.${(object ?? '').replace(/ /g, '_')}.${(context ?? '').replace(/ /g, '_')}`,
            counters,
          )
        }
      }
      put(values, 'locks', await one(s, LOCKS, 'status'))
      put(values, 'replication', await one(s, REPLICATION, 'status'))
      return { values, startedAt: server?.started_at ?? null }
    },

    charts: statusCharts,

    async advise(session) {
      return evaluate(await readFacts(session, (await this.snapshot(session)).values))
    },

    databases: (s) => adminTable(s, DATABASES, [], 'status'),

    async statements(session, opts = {}) {
      const s = pg(session)
      const orderBy = opts.orderBy ?? 'total_exec_time'
      if (!STATEMENT_ORDERS.includes(orderBy)) {
        throw new PgEngineError('other', `Statements cannot be ordered by "${String(orderBy)}"`)
      }
      const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 1000)
      // the extension's schema is whatever CREATE EXTENSION was given
      const schema = (
        await run(
          s,
          `SELECT n.nspname FROM pg_catalog.pg_extension e
             JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
            WHERE e.extname = 'pg_stat_statements'`,
          [],
          'status',
        )
      ).rows[0]?.[0]
      if (schema == null) return null
      try {
        return await adminTable(
          s,
          `SELECT t.queryid, r.rolname AS role, d.datname AS database, t.calls, t.rows,
                  t.total_exec_time, t.mean_exec_time, t.min_exec_time, t.max_exec_time,
                  t.plans, t.total_plan_time,
                  t.shared_blks_hit, t.shared_blks_read, t.shared_blks_dirtied, t.shared_blks_written,
                  t.temp_blks_read, t.temp_blks_written, t.query
             FROM ${ident(schema)}.pg_stat_statements t
             LEFT JOIN pg_catalog.pg_roles r ON r.oid = t.userid
             LEFT JOIN pg_catalog.pg_database d ON d.oid = t.dbid
            ORDER BY t.${orderBy} DESC NULLS LAST
            LIMIT ${limit}`,
          [],
          'status',
        )
      } catch (e) {
        // installed in the database but not loaded by the server (shared_preload_libraries), or in a
        // schema this role may not use: not usable either way
        const state = e instanceof PgEngineError ? e.engineError.sqlState : null
        if (state === '55000' || state === '42501') return null
        throw e
      }
    },
  }
}
