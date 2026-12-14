/**
 * Server statistics (`engine.feature('status')`) from the dynamic management views, under names that
 * do not change between versions. A value is the server's text.
 *
 *   server.*     version, edition, sessions, requests, the connection limit, processors and memory
 *   perf.*       sys.dm_os_performance_counters: the cumulative counters (…/sec) as totals since the
 *                server started, the others as they read now
 *   database.*   the counters of the connection's database (transactions, log)
 *   waits.*      sys.dm_os_wait_stats summed by kind, in milliseconds
 *
 * Everything but `server.version` and the start time needs VIEW SERVER STATE: without it the
 * snapshot holds those and `server.view_server_state` = 0, which the page shows as the reason.
 * The monitor's charts and the advisor are in ./advisor.ts.
 */
import type { Session, StatusPort, StatusSnapshot } from '@bettermyadmin/engine-api/server'
import { MssqlEngineError } from '../errors.ts'
import { evaluateMssql, mssqlStatusCharts, readMssqlFacts } from './advisor.ts'
import {
  type AdminTable,
  type TextRecord,
  hasServerPermission,
  mssqlAdminTable,
  mssqlRecords,
} from './run.ts'

/** The orders of the statement statistics, by the columns of sys.dm_exec_query_stats. */
export const STATEMENT_ORDERS = [
  'total_elapsed_time',
  'total_worker_time',
  'execution_count',
  'total_logical_reads',
  'avg_elapsed_time',
] as const
export type StatementOrder = (typeof STATEMENT_ORDERS)[number]

export interface MssqlStatusPort extends Required<StatusPort> {
  databases(s: Session): Promise<AdminTable>
  statements(s: Session, opts?: { orderBy?: string; limit?: number }): Promise<AdminTable | null>
}

/** The start time, read from tempdb (made again at each start), which every login may read. */
const BASIC = `
SELECT CONVERT(nvarchar(128), SERVERPROPERTY('ProductVersion')) AS version,
       CONVERT(nvarchar(128), SERVERPROPERTY('Edition')) AS edition,
       CONVERT(nvarchar(30), DATEADD(minute, DATEDIFF(minute, GETDATE(), GETUTCDATE()),
         (SELECT d.create_date FROM sys.databases d WHERE d.database_id = 2)), 126) AS started_at,
       CONVERT(nvarchar(20), (SELECT CONVERT(int, c.value_in_use) FROM sys.configurations c WHERE c.name = 'user connections')) AS max_connections`

const SERVER = `
SELECT CONVERT(nvarchar(20), COUNT(*)) AS sessions,
       CONVERT(nvarchar(20), SUM(CASE WHEN s.is_user_process = 1 THEN 1 ELSE 0 END)) AS connections,
       CONVERT(nvarchar(20), (SELECT COUNT(*) FROM sys.dm_exec_requests r JOIN sys.dm_exec_sessions x ON x.session_id = r.session_id
                               WHERE x.is_user_process = 1 AND r.session_id <> @@SPID)) AS active,
       CONVERT(nvarchar(20), (SELECT COUNT(*) FROM sys.dm_exec_requests r WHERE r.blocking_session_id <> 0)) AS blocked,
       CONVERT(nvarchar(20), SUM(CASE WHEN s.is_user_process = 1 AND s.status = 'sleeping' AND s.open_transaction_count > 0 THEN 1 ELSE 0 END)) AS idle_in_transaction,
       CONVERT(nvarchar(20), (SELECT i.cpu_count FROM sys.dm_os_sys_info i)) AS cpu_count,
       CONVERT(nvarchar(20), (SELECT i.physical_memory_kb * 1024 FROM sys.dm_os_sys_info i)) AS physical_memory
  FROM sys.dm_exec_sessions s`

/** Counter name (trimmed) → key; `per` marks the cumulative (…/sec) counters. */
const COUNTERS: readonly { object: string; counter: string; key: string; instance?: string }[] = [
  { object: 'SQL Statistics', counter: 'Batch Requests/sec', key: 'batch_requests' },
  { object: 'SQL Statistics', counter: 'SQL Compilations/sec', key: 'compilations' },
  { object: 'SQL Statistics', counter: 'SQL Re-Compilations/sec', key: 'recompilations' },
  { object: 'General Statistics', counter: 'Logins/sec', key: 'logins' },
  { object: 'General Statistics', counter: 'User Connections', key: 'user_connections' },
  { object: 'Buffer Manager', counter: 'Page life expectancy', key: 'page_life_expectancy' },
  { object: 'Buffer Manager', counter: 'Page reads/sec', key: 'page_reads' },
  { object: 'Buffer Manager', counter: 'Page writes/sec', key: 'page_writes' },
  { object: 'Buffer Manager', counter: 'Lazy writes/sec', key: 'lazy_writes' },
  { object: 'Buffer Manager', counter: 'Checkpoint pages/sec', key: 'checkpoint_pages' },
  { object: 'Buffer Manager', counter: 'Page lookups/sec', key: 'page_lookups' },
  { object: 'Access Methods', counter: 'Full Scans/sec', key: 'full_scans' },
  { object: 'Access Methods', counter: 'Index Searches/sec', key: 'index_searches' },
  { object: 'Access Methods', counter: 'Page Splits/sec', key: 'page_splits' },
  { object: 'Locks', counter: 'Lock Waits/sec', key: 'lock_waits', instance: '_Total' },
  { object: 'Locks', counter: 'Lock Timeouts/sec', key: 'lock_timeouts', instance: '_Total' },
  { object: 'Locks', counter: 'Number of Deadlocks/sec', key: 'deadlocks', instance: '_Total' },
  { object: 'Memory Manager', counter: 'Memory Grants Pending', key: 'memory_grants_pending' },
  { object: 'Memory Manager', counter: 'Target Server Memory (KB)', key: 'target_memory_kb' },
  { object: 'Memory Manager', counter: 'Total Server Memory (KB)', key: 'total_memory_kb' },
  { object: 'Transactions', counter: 'Free Space in tempdb (KB)', key: 'tempdb_free_kb' },
  { object: 'Transactions', counter: 'Version Store Size (KB)', key: 'version_store_kb' },
  { object: 'Databases', counter: 'Transactions/sec', key: 'transactions', instance: '_Total' },
]

/** The counters of one database, by `instance_name`. */
const DATABASE_COUNTERS: readonly { counter: string; key: string }[] = [
  { counter: 'Transactions/sec', key: 'transactions' },
  { counter: 'Write Transactions/sec', key: 'write_transactions' },
  { counter: 'Log Bytes Flushed/sec', key: 'log_bytes_flushed' },
  { counter: 'Log Flushes/sec', key: 'log_flushes' },
  { counter: 'Percent Log Used', key: 'percent_log_used' },
  { counter: 'Log File(s) Used Size (KB)', key: 'log_used_kb' },
  { counter: 'Data File(s) Size (KB)', key: 'data_kb' },
  { counter: 'Active Transactions', key: 'active_transactions' },
]

const lit = (s: string) => `N'${s.replace(/'/g, "''")}'`

const PERF = `
SELECT RTRIM(p.object_name) AS object, RTRIM(p.counter_name) AS counter, RTRIM(p.instance_name) AS instance,
       CONVERT(nvarchar(30), p.cntr_value) AS value
  FROM sys.dm_os_performance_counters p
 WHERE (RTRIM(p.counter_name) IN (${[...new Set(COUNTERS.map((c) => c.counter))].map(lit).join(', ')})
        AND (RTRIM(p.instance_name) IN (N'', N'_Total')))
    OR (p.object_name LIKE N'%:Databases%' AND RTRIM(p.instance_name) = DB_NAME()
        AND RTRIM(p.counter_name) IN (${DATABASE_COUNTERS.map((c) => lit(c.counter)).join(', ')}))
    OR (p.object_name LIKE N'%:Buffer Manager%' AND RTRIM(p.counter_name) IN (N'Buffer cache hit ratio', N'Buffer cache hit ratio base'))`

/** Waits that are idle time, not work held up: left out of every sum. */
const IDLE_WAITS = [
  'BROKER_EVENTHANDLER',
  'BROKER_RECEIVE_WAITFOR',
  'BROKER_TASK_STOP',
  'BROKER_TO_FLUSH',
  'BROKER_TRANSMITTER',
  'CHECKPOINT_QUEUE',
  'CLR_AUTO_EVENT',
  'CLR_MANUAL_EVENT',
  'DIRTY_PAGE_POLL',
  'DISPATCHER_QUEUE_SEMAPHORE',
  'FT_IFTS_SCHEDULER_IDLE_WAIT',
  'HADR_FILESTREAM_IOMGR_IOCOMPLETION',
  'HADR_WORK_QUEUE',
  'KSOURCE_WAKEUP',
  'LAZYWRITER_SLEEP',
  'LOGMGR_QUEUE',
  'ONDEMAND_TASK_QUEUE',
  'PARALLEL_REDO_WORKER_WAIT_WORK',
  'PREEMPTIVE_XE_GETTARGETSTATE',
  'PWAIT_ALL_COMPONENTS_INITIALIZED',
  'QDS_ASYNC_QUEUE',
  'QDS_CLEANUP_STALE_QUERIES_TASK_MAIN_LOOP_SLEEP',
  'QDS_PERSIST_TASK_MAIN_LOOP_SLEEP',
  'REQUEST_FOR_DEADLOCK_SEARCH',
  'RESOURCE_QUEUE',
  'SERVER_IDLE_CHECK',
  'SLEEP_BPOOL_FLUSH',
  'SLEEP_DBSTARTUP',
  'SLEEP_DCOMSTARTUP',
  'SLEEP_MASTERDBREADY',
  'SLEEP_MASTERMDREADY',
  'SLEEP_MASTERUPGRADED',
  'SLEEP_MSDBSTARTUP',
  'SLEEP_SYSTEMTASK',
  'SLEEP_TASK',
  'SLEEP_TEMPDBSTARTUP',
  'SNI_HTTP_ACCEPT',
  'SOS_WORK_DISPATCHER',
  'SP_SERVER_DIAGNOSTICS_SLEEP',
  'SQLTRACE_BUFFER_FLUSH',
  'SQLTRACE_INCREMENTAL_FLUSH_SLEEP',
  'WAIT_FOR_RESULTS',
  'WAITFOR',
  'WAITFOR_TASKSHUTDOWN',
  'WAIT_XTP_HOST_WAIT',
  'WAIT_XTP_OFFLINE_CKPT_NEW_LOG',
  'WAIT_XTP_CKPT_CLOSE',
  'XE_DISPATCHER_JOIN',
  'XE_DISPATCHER_WAIT',
  'XE_TIMER_EVENT',
]

const WAITS = `
SELECT CONVERT(nvarchar(30), SUM(w.wait_time_ms)) AS total_ms,
       CONVERT(nvarchar(30), SUM(w.signal_wait_time_ms)) AS signal_ms,
       CONVERT(nvarchar(30), SUM(CASE WHEN w.wait_type LIKE 'LCK[_]%' THEN w.wait_time_ms ELSE 0 END)) AS lock_ms,
       CONVERT(nvarchar(30), SUM(CASE WHEN w.wait_type LIKE 'PAGEIOLATCH[_]%' OR w.wait_type IN ('IO_COMPLETION', 'ASYNC_IO_COMPLETION') THEN w.wait_time_ms ELSE 0 END)) AS io_ms,
       CONVERT(nvarchar(30), SUM(CASE WHEN w.wait_type = 'WRITELOG' THEN w.wait_time_ms ELSE 0 END)) AS log_ms,
       CONVERT(nvarchar(30), SUM(CASE WHEN w.wait_type IN ('CXPACKET', 'CXCONSUMER', 'CXSYNC_PORT', 'CXSYNC_CONSUMER') THEN w.wait_time_ms ELSE 0 END)) AS parallelism_ms,
       CONVERT(nvarchar(30), SUM(CASE WHEN w.wait_type = 'RESOURCE_SEMAPHORE' THEN w.wait_time_ms ELSE 0 END)) AS memory_grant_ms,
       CONVERT(nvarchar(30), SUM(CASE WHEN w.wait_type = 'ASYNC_NETWORK_IO' THEN w.wait_time_ms ELSE 0 END)) AS network_ms,
       CONVERT(nvarchar(30), SUM(CASE WHEN w.wait_type LIKE 'PAGELATCH[_]%' THEN w.wait_time_ms ELSE 0 END)) AS page_latch_ms
  FROM sys.dm_os_wait_stats w
 WHERE w.wait_type NOT IN (${IDLE_WAITS.map((w) => `'${w}'`).join(', ')})`

/**
 * One row per database the login can see. Sizes come from sys.master_files (readable with VIEW ANY
 * DEFINITION, else each login's own databases); the last backups from msdb where it may read them.
 */
const databasesSql = (backups: boolean) => `
SELECT d.name AS [database], d.state_desc AS state, d.recovery_model_desc AS recovery_model,
       d.compatibility_level, d.collation_name AS collation, d.user_access_desc AS user_access,
       CONVERT(bit, d.is_read_only) AS read_only,
       CONVERT(bigint, (SELECT SUM(CONVERT(bigint, f.size)) * 8192 FROM sys.master_files f WHERE f.database_id = d.database_id AND f.type = 0)) AS data_bytes,
       CONVERT(bigint, (SELECT SUM(CONVERT(bigint, f.size)) * 8192 FROM sys.master_files f WHERE f.database_id = d.database_id AND f.type = 1)) AS log_bytes,
       d.log_reuse_wait_desc AS log_reuse_wait${
         backups
           ? `,
       (SELECT MAX(b.backup_finish_date) FROM msdb.dbo.backupset b WHERE b.database_name = d.name AND b.type = 'D') AS last_full_backup,
       (SELECT MAX(b.backup_finish_date) FROM msdb.dbo.backupset b WHERE b.database_name = d.name AND b.type = 'L') AS last_log_backup`
           : ''
       },
       d.create_date AS created
  FROM sys.databases d
 ORDER BY d.name`

async function one(s: Session, text: string, label: string): Promise<TextRecord | undefined> {
  return (await mssqlRecords(s, text, [], label))[0]
}

function put(values: Record<string, string>, prefix: string, row: TextRecord | undefined) {
  if (row === undefined) return
  for (const [key, value] of Object.entries(row)) if (value !== null) values[`${prefix}.${key}`] = value
}

/** Whether the login may read msdb's backup history. */
export async function canReadBackups(s: Session): Promise<boolean> {
  const r = await one(
    s,
    "SELECT CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME('msdb.dbo.backupset', 'OBJECT', 'SELECT'), 0)) AS ok",
    'status',
  )
  return r?.ok === '1'
}

export function createMssqlStatusPort(): MssqlStatusPort {
  return {
    statementOrders: STATEMENT_ORDERS,

    async snapshot(s): Promise<StatusSnapshot> {
      const values: Record<string, string> = {}
      const basic = await one(s, BASIC, 'status')
      const startedAt = basic?.started_at != null ? `${basic.started_at.slice(0, 19)}Z` : null
      if (basic !== undefined) {
        const { started_at: _, ...rest } = basic
        // 0 is the default: as many as the server can take
        if (rest.max_connections === '0') rest.max_connections = '32767'
        put(values, 'server', rest)
      }
      const state = await hasServerPermission(s, 'VIEW SERVER STATE')
      values['server.view_server_state'] = state ? '1' : '0'
      if (!state) return { values, startedAt }

      put(values, 'server', await one(s, SERVER, 'status'))
      let hit: number | null = null
      let hitBase: number | null = null
      for (const r of await mssqlRecords(s, PERF, [], 'status')) {
        const counter = r.counter ?? ''
        if (counter === 'Buffer cache hit ratio') hit = Number(r.value)
        else if (counter === 'Buffer cache hit ratio base') hitBase = Number(r.value)
        else if ((r.object ?? '').endsWith(':Databases') && r.instance !== '_Total') {
          const c = DATABASE_COUNTERS.find((x) => x.counter === counter)
          if (c !== undefined && r.value != null) values[`database.${c.key}`] = r.value
        } else {
          const c = COUNTERS.find((x) => x.counter === counter && (r.object ?? '').endsWith(`:${x.object}`))
          if (c !== undefined && r.value != null && (c.instance ?? '') === (r.instance ?? ''))
            values[`perf.${c.key}`] = r.value
        }
      }
      // the counter is a ratio of two others over a recent window, not a total
      if (hit !== null && hitBase !== null && hitBase > 0)
        values['perf.buffer_cache_hit_ratio'] = String(Math.round((hit / hitBase) * 10000) / 100)
      put(values, 'waits', await one(s, WAITS, 'status'))
      return { values, startedAt }
    },

    charts: mssqlStatusCharts,

    async advise(s) {
      const snapshot = await this.snapshot(s)
      if (snapshot.values['server.view_server_state'] !== '1')
        throw new MssqlEngineError('permission', 'The advisor needs the VIEW SERVER STATE permission')
      return evaluateMssql(await readMssqlFacts(s, snapshot.values))
    },

    async databases(s) {
      return mssqlAdminTable(s, databasesSql(await canReadBackups(s)), [], 'status')
    },

    async statements(s, opts = {}) {
      const orderBy = opts.orderBy ?? 'total_elapsed_time'
      if (!(STATEMENT_ORDERS as readonly string[]).includes(orderBy))
        throw new MssqlEngineError('invalid-value', `Statements cannot be ordered by "${orderBy}"`)
      // without VIEW SERVER STATE the plan cache is not readable at all
      if (!(await hasServerPermission(s, 'VIEW SERVER STATE'))) return null
      const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 1000)
      const order =
        orderBy === 'avg_elapsed_time'
          ? 'q.total_elapsed_time / NULLIF(q.execution_count, 0)'
          : `q.${orderBy}`
      // times are in microseconds; shown in milliseconds like the other engines
      return mssqlAdminTable(
        s,
        `SELECT TOP (${limit}) DB_NAME(t.dbid) AS [database], q.execution_count,
                CONVERT(decimal(19, 3), q.total_elapsed_time / 1000.0) AS total_elapsed_ms,
                CONVERT(decimal(19, 3), q.total_elapsed_time / 1000.0 / NULLIF(q.execution_count, 0)) AS avg_elapsed_ms,
                CONVERT(decimal(19, 3), q.max_elapsed_time / 1000.0) AS max_elapsed_ms,
                CONVERT(decimal(19, 3), q.total_worker_time / 1000.0) AS total_cpu_ms,
                q.total_logical_reads, q.total_physical_reads, q.total_logical_writes, q.total_rows,
                q.creation_time AS cached, q.last_execution_time AS last_run,
                SUBSTRING(t.text, q.statement_start_offset / 2 + 1,
                  (CASE q.statement_end_offset WHEN -1 THEN DATALENGTH(t.text) ELSE q.statement_end_offset END
                   - q.statement_start_offset) / 2 + 1) AS query
           FROM sys.dm_exec_query_stats q
          CROSS APPLY sys.dm_exec_sql_text(q.sql_handle) t
          ORDER BY ${order} DESC`,
        [],
        'status',
      )
    },
  }
}
