/**
 * The monitor's charts and the advisor of a PostgreSQL server (docs/reference/postgresql-advisor.md).
 *
 * The charts draw keys of the status snapshot (./status.ts). The advisor reads its facts in a few
 * statements (the snapshot's counters, settings, the oldest transactions, replication, dead rows,
 * transaction ID age) and runs pure rules over them: `RULES` is what the documentation lists and
 * the unit tests check one by one.
 */
import type { AdvisorFinding, Session, StatusChart } from '@bettermyadmin/engine-api/server'
import { pg } from '../session.ts'
import { atLeast, major } from '../version.ts'
import { records, run } from './run.ts'

export function statusCharts(session: Session): StatusChart[] {
  const s = pg(session)
  const v14 = atLeast(s.identity, major(14))
  return [
    {
      id: 'connections',
      label: 'Connections',
      unit: 'count',
      series: [
        { key: 'server.connections', label: 'Client connections', kind: 'value' },
        { key: 'server.active', label: 'Active', kind: 'value' },
        { key: 'server.idle_in_transaction', label: 'Idle in transaction', kind: 'value' },
        { key: 'server.max_connections', label: 'Maximum', kind: 'value' },
      ],
    },
    {
      id: 'transactions',
      label: 'Transactions per second',
      unit: 'count',
      series: [
        { key: 'database.xact_commit', label: 'Commits', kind: 'rate' },
        { key: 'database.xact_rollback', label: 'Rollbacks', kind: 'rate' },
      ],
    },
    {
      id: 'cache-hit',
      label: 'Cache hit ratio',
      unit: 'percent',
      series: [
        { key: 'database.blks_hit', of: 'database.blks_read', label: 'Buffer cache hits', kind: 'ratio' },
      ],
    },
    {
      id: 'rows',
      label: 'Rows per second',
      unit: 'count',
      series: [
        { key: 'database.tup_fetched', label: 'Fetched', kind: 'rate' },
        { key: 'database.tup_inserted', label: 'Inserted', kind: 'rate' },
        { key: 'database.tup_updated', label: 'Updated', kind: 'rate' },
        { key: 'database.tup_deleted', label: 'Deleted', kind: 'rate' },
      ],
    },
    {
      id: 'locks',
      label: 'Locks',
      unit: 'count',
      series: [
        { key: 'locks.granted', label: 'Held', kind: 'value' },
        { key: 'locks.waiting', label: 'Waited for', kind: 'value' },
        { key: 'database.deadlocks', label: 'Deadlocks per second', kind: 'rate' },
      ],
    },
    {
      id: 'temp',
      label: 'Temporary files',
      unit: 'bytes',
      series: [{ key: 'database.temp_bytes', label: 'Written per second', kind: 'rate' }],
    },
    ...(v14
      ? [
          {
            id: 'wal',
            label: 'WAL',
            unit: 'bytes' as const,
            series: [{ key: 'wal.wal_bytes', label: 'Written per second', kind: 'rate' as const }],
          },
        ]
      : []),
    {
      id: 'checkpoints',
      label: 'Checkpoints',
      unit: 'count',
      series: [
        { key: 'checkpointer.num_timed', label: 'Timed', kind: 'rate' },
        { key: 'checkpointer.num_requested', label: 'Requested', kind: 'rate' },
      ],
    },
    {
      id: 'replication',
      label: 'Replication lag',
      unit: 'seconds',
      series: [
        { key: 'replication.max_replay_lag', label: 'Largest replay lag of a standby', kind: 'value' },
        { key: 'replication.receive_lag', label: 'Lag of this standby', kind: 'value' },
      ],
    },
  ]
}

/** What the rules read. Numbers are null where the server did not report them. */
export interface AdvisorFacts {
  values: Readonly<Record<string, string>>
  settings: Readonly<Record<string, string>>
  /** Seconds the oldest transaction that is idle in transaction has been open. */
  oldestIdleInTransaction: number | null
  /** Seconds the longest running statement of a client has run. */
  longestQuery: number | null
  /** The largest replay lag of a standby, in seconds. */
  replayLag: number | null
  /** Replication slots that are not used and the WAL they hold back, in bytes. */
  inactiveSlots: { count: number; retained: number }
  /** The age of the oldest unfrozen transaction ID of any database. */
  xidAge: number | null
  /** Tables of the current database with many dead rows: name, dead rows and the share of dead rows (0–1). */
  bloated: readonly { table: string; dead: number; share: number }[]
  statStatements: boolean
}

export interface AdvisorRule {
  id: string
  label: string
  severity: (f: AdvisorFacts) => AdvisorFinding['severity'] | null
  value: (f: AdvisorFacts) => string
  justification: string
  recommendation: string
  settings?: readonly string[]
}

const num = (v: string | undefined | null): number | null => {
  if (v === undefined || v === null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
const pct = (n: number) => `${(n * 100).toFixed(1)}%`
const secs = (n: number) =>
  n >= 3600 ? `${(n / 3600).toFixed(1)} h` : n >= 60 ? `${Math.round(n / 60)} min` : `${Math.round(n)} s`

function hitRatio(f: AdvisorFacts): { ratio: number; reads: number } | null {
  const hit = num(f.values['database.blks_hit'])
  const read = num(f.values['database.blks_read'])
  if (hit === null || read === null || hit + read === 0) return null
  return { ratio: hit / (hit + read), reads: read }
}
function connectionShare(f: AdvisorFacts): number | null {
  const n = num(f.values['server.connections'])
  const max = num(f.values['server.max_connections'])
  return n === null || max === null || max === 0 ? null : n / max
}
function rollbackShare(f: AdvisorFacts): { share: number; total: number } | null {
  const c = num(f.values['database.xact_commit'])
  const r = num(f.values['database.xact_rollback'])
  if (c === null || r === null || c + r === 0) return null
  return { share: r / (c + r), total: c + r }
}
function checkpoints(f: AdvisorFacts): { timed: number; requested: number } | null {
  const timed = num(f.values['checkpointer.num_timed'])
  const requested = num(f.values['checkpointer.num_requested'])
  return timed === null || requested === null ? null : { timed, requested }
}
const GB = 1024 ** 3

export const RULES: readonly AdvisorRule[] = [
  {
    id: 'fsync-off',
    label: 'fsync is off',
    severity: (f) => (f.settings.fsync === 'off' ? 'critical' : null),
    value: (f) => `fsync = ${f.settings.fsync ?? ''}`,
    justification:
      'Without fsync a crash of the operating system or the machine can corrupt the database beyond repair.',
    recommendation: 'Set fsync = on, unless the data can be thrown away (a test server).',
    settings: ['fsync'],
  },
  {
    id: 'autovacuum-off',
    label: 'Autovacuum is off',
    severity: (f) => (f.settings.autovacuum === 'off' ? 'critical' : null),
    value: (f) => `autovacuum = ${f.settings.autovacuum ?? ''}`,
    justification:
      'Without autovacuum dead rows pile up, statistics go stale and transaction IDs are not frozen, which ends in a forced shutdown to prevent wraparound.',
    recommendation: 'Set autovacuum = on; tune it per table rather than turning it off.',
    settings: ['autovacuum'],
  },
  {
    id: 'xid-wraparound',
    label: 'Transaction IDs near wraparound',
    severity: (f) =>
      f.xidAge === null
        ? null
        : f.xidAge > 1_500_000_000
          ? 'critical'
          : f.xidAge > 1_000_000_000
            ? 'warning'
            : null,
    value: (f) => `${(f.xidAge ?? 0).toLocaleString('en-US')} transactions`,
    justification:
      'The oldest unfrozen transaction ID of a database is far behind. At about two billion the server stops accepting writes to prevent wraparound.',
    recommendation:
      'Run VACUUM (FREEZE) on the oldest tables of that database and find what keeps autovacuum from freezing them.',
    settings: ['autovacuum_freeze_max_age'],
  },
  {
    id: 'inactive-replication-slots',
    label: 'Replication slots are not used',
    severity: (f) =>
      f.inactiveSlots.count === 0 ? null : f.inactiveSlots.retained > 10 * GB ? 'critical' : 'warning',
    value: (f) =>
      `${f.inactiveSlots.count} slot(s), ${(f.inactiveSlots.retained / 1024 ** 2).toFixed(0)} MiB of WAL held`,
    justification:
      'A slot nobody reads keeps all WAL since its position: the disk fills and vacuum cannot remove dead rows.',
    recommendation:
      'Drop the slots that are no longer needed (pg_drop_replication_slot), or set max_slot_wal_keep_size.',
    settings: ['max_slot_wal_keep_size'],
  },
  {
    id: 'replication-lag',
    label: 'A standby lags behind',
    severity: (f) =>
      f.replayLag === null ? null : f.replayLag > 300 ? 'critical' : f.replayLag > 30 ? 'warning' : null,
    value: (f) => secs(f.replayLag ?? 0),
    justification:
      'A standby replays the changes of the primary late: reads from it are stale and a failover would lose time.',
    recommendation:
      'Look at the network and the I/O of the standby, and at long queries on it that hold replay back.',
    settings: ['max_standby_streaming_delay', 'hot_standby_feedback'],
  },
  {
    id: 'connections-near-limit',
    label: 'Connections near the limit',
    severity: (f) => {
      const share = connectionShare(f)
      return share === null ? null : share >= 0.95 ? 'critical' : share >= 0.8 ? 'warning' : null
    },
    value: (f) => pct(connectionShare(f) ?? 0),
    justification: 'Most of max_connections is taken; new clients will be refused once it is reached.',
    recommendation:
      'Put a connection pooler (PgBouncer) in front of the server, or close idle connections of the applications.',
    settings: ['max_connections'],
  },
  {
    id: 'idle-in-transaction',
    label: 'Transactions left open',
    severity: (f) =>
      f.oldestIdleInTransaction === null
        ? null
        : f.oldestIdleInTransaction > 3600
          ? 'warning'
          : f.oldestIdleInTransaction > 300
            ? 'info'
            : null,
    value: (f) => secs(f.oldestIdleInTransaction ?? 0),
    justification:
      'A session has been idle inside a transaction for a long time. It holds its locks and keeps vacuum from removing rows that changed since it began.',
    recommendation: 'Fix the application that leaves it open, and set idle_in_transaction_session_timeout.',
    settings: ['idle_in_transaction_session_timeout'],
  },
  {
    id: 'long-running-query',
    label: 'A statement runs for a long time',
    severity: (f) => (f.longestQuery !== null && f.longestQuery > 600 ? 'info' : null),
    value: (f) => secs(f.longestQuery ?? 0),
    justification: 'A statement of a client has run for more than ten minutes.',
    recommendation:
      'Look at it on the Processes page; set statement_timeout for the roles that should not run such statements.',
    settings: ['statement_timeout'],
  },
  {
    id: 'cache-hit-ratio',
    label: 'Low buffer cache hit ratio',
    severity: (f) => {
      const h = hitRatio(f)
      return h === null || h.reads < 10_000
        ? null
        : h.ratio < 0.9
          ? 'warning'
          : h.ratio < 0.99
            ? 'info'
            : null
    },
    value: (f) => pct(hitRatio(f)?.ratio ?? 0),
    justification:
      'Many blocks of this database are read from outside shared_buffers (the operating system cache or the disk).',
    recommendation:
      'Raise shared_buffers (about a quarter of the memory is usual), or look for statements that read whole large tables.',
    settings: ['shared_buffers', 'effective_cache_size'],
  },
  {
    id: 'rollback-ratio',
    label: 'Many transactions roll back',
    severity: (f) => {
      const r = rollbackShare(f)
      return r === null || r.total < 1000 ? null : r.share > 0.05 ? 'warning' : null
    },
    value: (f) => pct(rollbackShare(f)?.share ?? 0),
    justification:
      'More than one transaction in twenty of this database ends in a rollback: work is done and thrown away.',
    recommendation: 'Look in the server log for the errors that cause them.',
  },
  {
    id: 'deadlocks',
    label: 'Deadlocks happened',
    severity: (f) => ((num(f.values['database.deadlocks']) ?? 0) > 0 ? 'warning' : null),
    value: (f) => f.values['database.deadlocks'] ?? '0',
    justification: 'Transactions of this database waited on each other and the server cancelled one of them.',
    recommendation:
      'Make the transactions take their locks in the same order; set log_lock_waits = on to see which ones.',
    settings: ['deadlock_timeout', 'log_lock_waits'],
  },
  {
    id: 'temp-files',
    label: 'Sorts and hashes spill to disk',
    severity: (f) => ((num(f.values['database.temp_bytes']) ?? 0) > GB ? 'info' : null),
    value: (f) => `${((num(f.values['database.temp_bytes']) ?? 0) / GB).toFixed(1)} GiB`,
    justification:
      'Statements of this database wrote large temporary files: their sorts and hash tables did not fit in work_mem.',
    recommendation:
      'Raise work_mem for the roles or statements that need it; set log_temp_files to find them.',
    settings: ['work_mem', 'log_temp_files'],
  },
  {
    id: 'requested-checkpoints',
    label: 'Checkpoints are forced by WAL volume',
    severity: (f) => {
      const c = checkpoints(f)
      return c === null || c.timed + c.requested < 10 ? null : c.requested > c.timed ? 'warning' : null
    },
    value: (f) => {
      const c = checkpoints(f)
      return c === null ? '' : `${c.requested} requested, ${c.timed} timed`
    },
    justification:
      'Most checkpoints start because max_wal_size was reached, not on schedule: each writes many pages at once.',
    recommendation: 'Raise max_wal_size so that checkpoints happen on checkpoint_timeout.',
    settings: ['max_wal_size', 'checkpoint_timeout'],
  },
  {
    id: 'dead-rows',
    label: 'Tables with many dead rows',
    severity: (f) => (f.bloated.length > 0 ? 'warning' : null),
    value: (f) => f.bloated.map((b) => `${b.table} (${pct(b.share)})`).join(', '),
    justification:
      'These tables hold more than a fifth of dead rows: scans read them and the table and its indexes grow.',
    recommendation:
      'Run VACUUM on them, and lower autovacuum_vacuum_scale_factor for tables that change much.',
    settings: ['autovacuum_vacuum_scale_factor'],
  },
  {
    id: 'statements-not-collected',
    label: 'Statement statistics are not collected',
    severity: (f) => (f.statStatements ? null : 'info'),
    value: () => 'pg_stat_statements',
    justification: 'Without pg_stat_statements the server does not say which statements cost most.',
    recommendation:
      'Add pg_stat_statements to shared_preload_libraries and run CREATE EXTENSION pg_stat_statements.',
    settings: ['shared_preload_libraries'],
  },
]

const RANK = { critical: 0, warning: 1, info: 2 } as const

/** The rules that hold, the most severe first. */
export function evaluate(facts: AdvisorFacts, rules: readonly AdvisorRule[] = RULES): AdvisorFinding[] {
  const out: AdvisorFinding[] = []
  for (const r of rules) {
    const severity = r.severity(facts)
    if (severity === null) continue
    out.push({
      id: r.id,
      label: r.label,
      severity,
      value: r.value(facts),
      justification: r.justification,
      recommendation: r.recommendation,
      ...(r.settings !== undefined ? { settings: [...r.settings] } : {}),
    })
  }
  return out.sort((a, b) => RANK[a.severity] - RANK[b.severity])
}

const SETTINGS = [
  'fsync',
  'autovacuum',
  'shared_buffers',
  'work_mem',
  'max_wal_size',
  'shared_preload_libraries',
]

/** The facts of the server as it is, around a snapshot's values. */
export async function readFacts(
  session: Session,
  values: Readonly<Record<string, string>>,
): Promise<AdvisorFacts> {
  const s = pg(session)
  const settings: Record<string, string> = {}
  for (const r of records(
    await run(
      s,
      'SELECT name, setting FROM pg_catalog.pg_settings WHERE name = ANY ($1::pg_catalog.text[])',
      [`{${SETTINGS.join(',')}}`],
      'advisor',
    ),
  )) {
    if (r.name != null && r.setting != null) settings[r.name] = r.setting
  }
  const activity = records(
    await run(
      s,
      `SELECT pg_catalog.max(EXTRACT(EPOCH FROM pg_catalog.now() - a.state_change))
                FILTER (WHERE a.state LIKE 'idle in transaction%')::pg_catalog.text AS idle,
              pg_catalog.max(EXTRACT(EPOCH FROM pg_catalog.now() - a.query_start))
                FILTER (WHERE a.state = 'active' AND a.backend_type = 'client backend'
                          AND a.pid <> pg_catalog.pg_backend_pid())::pg_catalog.text AS longest
         FROM pg_catalog.pg_stat_activity a`,
      [],
      'advisor',
    ),
  )[0]
  const slots = records(
    await run(
      s,
      `SELECT pg_catalog.count(*)::pg_catalog.text AS n,
              COALESCE(pg_catalog.sum(pg_catalog.pg_wal_lsn_diff(
                CASE WHEN pg_catalog.pg_is_in_recovery() THEN pg_catalog.pg_last_wal_receive_lsn()
                     ELSE pg_catalog.pg_current_wal_lsn() END, r.restart_lsn)), 0)::pg_catalog.text AS retained
         FROM pg_catalog.pg_replication_slots r WHERE NOT r.active`,
      [],
      'advisor',
    ),
  )[0]
  const xid = (
    await run(
      s,
      'SELECT pg_catalog.max(pg_catalog.age(d.datfrozenxid))::pg_catalog.text FROM pg_catalog.pg_database d',
      [],
      'advisor',
    )
  ).rows[0]?.[0]
  const bloated = records(
    await run(
      s,
      `SELECT pg_catalog.quote_ident(t.schemaname) || '.' || pg_catalog.quote_ident(t.relname) AS name,
              t.n_dead_tup::pg_catalog.text AS dead,
              (t.n_dead_tup::pg_catalog.float8 / (t.n_live_tup + t.n_dead_tup))::pg_catalog.text AS share
         FROM pg_catalog.pg_stat_user_tables t
        WHERE t.n_dead_tup > 10000 AND t.n_dead_tup > 0.2 * (t.n_live_tup + t.n_dead_tup)
        ORDER BY t.n_dead_tup DESC LIMIT 10`,
      [],
      'advisor',
    ),
  )
  const statStatements =
    (
      await run(
        s,
        "SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pg_stat_statements'",
        [],
        'advisor',
      )
    ).rows.length > 0
  return {
    values,
    settings,
    oldestIdleInTransaction: num(activity?.idle),
    longestQuery: num(activity?.longest),
    replayLag: num(values['replication.max_replay_lag']),
    inactiveSlots: { count: num(slots?.n) ?? 0, retained: num(slots?.retained) ?? 0 },
    xidAge: num(xid),
    bloated: bloated.map((b) => ({ table: b.name ?? '', dead: num(b.dead) ?? 0, share: num(b.share) ?? 0 })),
    statStatements,
  }
}
