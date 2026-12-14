/**
 * The monitor's charts and the advisor of a SQL Server (docs/reference/sqlserver-advisor.md).
 *
 * The charts draw keys of the status snapshot (./status.ts). The advisor reads its facts in a few
 * statements (the snapshot's counters, the configuration, the databases and their backups, the
 * longest requests and open transactions) and runs pure rules over them: `RULES` is what the
 * documentation lists and the unit tests check one by one.
 */
import type { AdvisorFinding, Session, StatusChart } from '@bettermyadmin/engine-api/server'
import { mssqlRecords } from './run.ts'

export function mssqlStatusCharts(_s: Session): StatusChart[] {
  return [
    {
      id: 'connections',
      label: 'Connections',
      unit: 'count',
      series: [
        { key: 'server.connections', label: 'Client connections', kind: 'value' },
        { key: 'server.active', label: 'Active requests', kind: 'value' },
        { key: 'server.blocked', label: 'Blocked requests', kind: 'value' },
        { key: 'server.idle_in_transaction', label: 'Idle in transaction', kind: 'value' },
      ],
    },
    {
      id: 'batches',
      label: 'Batches per second',
      unit: 'count',
      series: [
        { key: 'perf.batch_requests', label: 'Batch requests', kind: 'rate' },
        { key: 'perf.compilations', label: 'Compilations', kind: 'rate' },
        { key: 'perf.recompilations', label: 'Recompilations', kind: 'rate' },
      ],
    },
    {
      id: 'transactions',
      label: 'Transactions per second',
      unit: 'count',
      series: [
        { key: 'perf.transactions', label: 'All databases', kind: 'rate' },
        { key: 'database.transactions', label: 'This database', kind: 'rate' },
      ],
    },
    {
      id: 'cache-hit',
      label: 'Cache hit ratio',
      unit: 'percent',
      series: [{ key: 'perf.buffer_cache_hit_ratio', label: 'Buffer cache hits', kind: 'value' }],
    },
    {
      id: 'page-life',
      label: 'Page life expectancy',
      unit: 'seconds',
      series: [{ key: 'perf.page_life_expectancy', label: 'Page life expectancy', kind: 'value' }],
    },
    {
      id: 'pages',
      label: 'Pages per second',
      unit: 'count',
      series: [
        { key: 'perf.page_reads', label: 'Read', kind: 'rate' },
        { key: 'perf.page_writes', label: 'Written', kind: 'rate' },
        { key: 'perf.lazy_writes', label: 'Lazy writes', kind: 'rate' },
      ],
    },
    {
      id: 'locks',
      label: 'Locks',
      unit: 'count',
      series: [
        { key: 'perf.lock_waits', label: 'Lock waits per second', kind: 'rate' },
        { key: 'perf.lock_timeouts', label: 'Lock timeouts per second', kind: 'rate' },
        { key: 'perf.deadlocks', label: 'Deadlocks per second', kind: 'rate' },
      ],
    },
    {
      id: 'waits',
      label: 'Waits (ms per second)',
      unit: 'count',
      series: [
        { key: 'waits.lock_ms', label: 'Locks', kind: 'rate' },
        { key: 'waits.io_ms', label: 'Data file I/O', kind: 'rate' },
        { key: 'waits.log_ms', label: 'Log writes', kind: 'rate' },
        { key: 'waits.parallelism_ms', label: 'Parallelism', kind: 'rate' },
        { key: 'waits.signal_ms', label: 'Waiting for a processor', kind: 'rate' },
      ],
    },
    {
      id: 'log',
      label: 'Log',
      unit: 'bytes',
      series: [{ key: 'database.log_bytes_flushed', label: 'Flushed per second', kind: 'rate' }],
    },
  ]
}

/** A database as the rules see it. Ages are seconds since the last backup, null for never. */
export interface DatabaseFacts {
  name: string
  system: boolean
  online: boolean
  recovery: string
  autoClose: boolean
  autoShrink: boolean
  pageVerify: string
  /** Seconds since the last full backup; null: never; undefined: the history is not readable. */
  fullBackupAge?: number | null | undefined
  logBackupAge?: number | null | undefined
  percentLogUsed: number | null
}

/** What the rules read. Numbers are null where the server did not report them. */
export interface AdvisorFacts {
  values: Readonly<Record<string, string>>
  /** sys.configurations by name: the value in use. */
  settings: Readonly<Record<string, string>>
  databases: readonly DatabaseFacts[]
  /** Seconds the longest running request of a client has run. */
  longestQuery: number | null
  /** Seconds the longest blocked request has waited. */
  longestBlock: number | null
  /** Seconds the oldest transaction of a sleeping session has been open. */
  oldestIdleTransaction: number | null
  tempdbDataFiles: number | null
  /** Rows of msdb.dbo.suspect_pages; null when it is not readable. */
  suspectPages: number | null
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
const pct = (n: number) => `${n.toFixed(1)}%`
const secs = (n: number) =>
  n >= 86400
    ? `${(n / 86400).toFixed(1)} d`
    : n >= 3600
      ? `${(n / 3600).toFixed(1)} h`
      : n >= 60
        ? `${Math.round(n / 60)} min`
        : `${Math.round(n)} s`
const names = (dbs: readonly DatabaseFacts[]) => dbs.map((d) => d.name).join(', ')
const DAY = 86400

const userDbs = (f: AdvisorFacts) => f.databases.filter((d) => !d.system && d.online)
const noFullBackup = (f: AdvisorFacts) =>
  userDbs(f).filter(
    (d) => d.fullBackupAge !== undefined && (d.fullBackupAge === null || d.fullBackupAge > 7 * DAY),
  )
const noLogBackup = (f: AdvisorFacts) =>
  userDbs(f).filter(
    (d) =>
      d.recovery !== 'SIMPLE' &&
      d.fullBackupAge != null &&
      d.logBackupAge !== undefined &&
      (d.logBackupAge === null || d.logBackupAge > DAY),
  )
/** The database whose log is the fullest. */
const fullestLog = (f: AdvisorFacts): DatabaseFacts | null => {
  let out: DatabaseFacts | null = null
  for (const d of f.databases)
    if (d.percentLogUsed !== null && (out === null || d.percentLogUsed > (out.percentLogUsed ?? 0))) out = d
  return out
}
const logUse = (f: AdvisorFacts) => fullestLog(f)?.percentLogUsed ?? null
function connectionShare(f: AdvisorFacts): number | null {
  const n = num(f.values['server.connections'])
  const max = num(f.values['server.max_connections'])
  return n === null || max === null || max === 0 ? null : n / max
}
function compileShare(f: AdvisorFacts): { share: number; batches: number } | null {
  const b = num(f.values['perf.batch_requests'])
  const c = num(f.values['perf.compilations'])
  return b === null || c === null || b === 0 ? null : { share: c / b, batches: b }
}

/** The maximum the server ships with: no limit. */
const UNLIMITED_MEMORY = '2147483647'

export const RULES: readonly AdvisorRule[] = [
  {
    id: 'suspect-pages',
    label: 'Damaged pages were found',
    severity: (f) => ((f.suspectPages ?? 0) > 0 ? 'critical' : null),
    value: (f) => `${f.suspectPages ?? 0} page(s) in msdb.dbo.suspect_pages`,
    justification:
      'The server read pages whose checksum or torn-page bits did not match: the storage returned damaged data.',
    recommendation:
      'Run DBCC CHECKDB on the databases named in msdb.dbo.suspect_pages, look at the storage, and restore from a backup where it cannot be repaired.',
  },
  {
    id: 'log-nearly-full',
    label: 'The transaction log is nearly full',
    severity: (f) => {
      const v = logUse(f)
      return v === null ? null : v > 90 ? 'critical' : v > 75 ? 'warning' : null
    },
    value: (f) => `${fullestLog(f)?.name ?? ''}: ${pct(logUse(f) ?? 0)}`,
    justification:
      'Most of the log of a database is in use. When it is full and cannot grow, every change to the database fails.',
    recommendation:
      'Back up the log (FULL or BULK_LOGGED recovery), or find what keeps it from being reused (log_reuse_wait_desc in sys.databases).',
  },
  {
    id: 'no-full-backup',
    label: 'Databases without a recent full backup',
    severity: (f) => (noFullBackup(f).length > 0 ? 'warning' : null),
    value: (f) => names(noFullBackup(f)),
    justification:
      'A user database has had no full backup in the last seven days, or never: it cannot be restored.',
    recommendation: 'Schedule BACKUP DATABASE for every user database, and test restoring it.',
  },
  {
    id: 'no-log-backup',
    label: 'Logs that are never backed up',
    severity: (f) => (noLogBackup(f).length > 0 ? 'warning' : null),
    value: (f) => names(noLogBackup(f)),
    justification:
      'A database in FULL or BULK_LOGGED recovery has had no log backup in the last day: its log keeps growing, and a point-in-time restore is not possible.',
    recommendation:
      'Schedule BACKUP LOG for it, or set its recovery model to SIMPLE if point-in-time restore is not needed.',
  },
  {
    id: 'page-verify',
    label: 'Page verification is not CHECKSUM',
    severity: (f) => (userDbs(f).some((d) => d.pageVerify !== 'CHECKSUM') ? 'warning' : null),
    value: (f) => names(userDbs(f).filter((d) => d.pageVerify !== 'CHECKSUM')),
    justification: 'Without page checksums, damage done by the storage is not detected when a page is read.',
    recommendation:
      'ALTER DATABASE … SET PAGE_VERIFY CHECKSUM (pages get a checksum as they are next written).',
  },
  {
    id: 'auto-shrink',
    label: 'AUTO_SHRINK is on',
    severity: (f) => (userDbs(f).some((d) => d.autoShrink) ? 'warning' : null),
    value: (f) => names(userDbs(f).filter((d) => d.autoShrink)),
    justification:
      'Shrinking moves pages around and fragments every index, and the files grow again: it costs I/O for nothing.',
    recommendation: 'ALTER DATABASE … SET AUTO_SHRINK OFF; shrink by hand, once, after deleting much data.',
  },
  {
    id: 'auto-close',
    label: 'AUTO_CLOSE is on',
    severity: (f) => (userDbs(f).some((d) => d.autoClose) ? 'warning' : null),
    value: (f) => names(userDbs(f).filter((d) => d.autoClose)),
    justification:
      'The database is closed when its last user leaves and opened again at the next connection, emptying its plans and pages from memory each time.',
    recommendation: 'ALTER DATABASE … SET AUTO_CLOSE OFF.',
  },
  {
    id: 'memory-grants-pending',
    label: 'Queries wait for memory',
    severity: (f) => ((num(f.values['perf.memory_grants_pending']) ?? 0) > 0 ? 'warning' : null),
    value: (f) => `${f.values['perf.memory_grants_pending'] ?? '0'} waiting`,
    justification: 'Queries are waiting for the memory their sorts and hashes need before they can start.',
    recommendation:
      'Give the server more memory (max server memory), or find the queries that ask for large grants (bad estimates, missing indexes).',
    settings: ['max server memory (MB)'],
  },
  {
    id: 'page-life-expectancy',
    label: 'Pages stay a short time in memory',
    severity: (f) => {
      const v = num(f.values['perf.page_life_expectancy'])
      return v === null ? null : v < 300 ? 'warning' : null
    },
    value: (f) => `${f.values['perf.page_life_expectancy'] ?? ''} s`,
    justification:
      'A page read into the buffer pool stays there less than five minutes: the server reads the same data from disk again and again.',
    recommendation: 'Give the server more memory, or look for statements that scan large tables.',
    settings: ['max server memory (MB)'],
  },
  {
    id: 'cache-hit-ratio',
    label: 'Low buffer cache hit ratio',
    severity: (f) => {
      const v = num(f.values['perf.buffer_cache_hit_ratio'])
      return v === null ? null : v < 90 ? 'warning' : v < 95 ? 'info' : null
    },
    value: (f) => pct(num(f.values['perf.buffer_cache_hit_ratio']) ?? 0),
    justification: 'Many of the pages asked for recently were not in memory and were read from disk.',
    recommendation: 'Give the server more memory, or look for statements that read whole large tables.',
    settings: ['max server memory (MB)'],
  },
  {
    id: 'max-server-memory',
    label: 'Server memory is not limited',
    severity: (f) => (f.settings['max server memory (MB)'] === UNLIMITED_MEMORY ? 'info' : null),
    value: (f) => `max server memory (MB) = ${f.settings['max server memory (MB)'] ?? ''}`,
    justification:
      'With no limit the buffer pool takes nearly all the memory of the machine, leaving the operating system and other processes short.',
    recommendation:
      'Set max server memory to the memory of the machine less what the system and other services need.',
    settings: ['max server memory (MB)'],
  },
  {
    id: 'maxdop',
    label: 'Parallelism is not limited',
    severity: (f) =>
      f.settings['max degree of parallelism'] === '0' && (num(f.values['server.cpu_count']) ?? 0) > 8
        ? 'info'
        : null,
    value: (f) => `max degree of parallelism = 0, ${f.values['server.cpu_count'] ?? ''} processors`,
    justification:
      'A single query may use every processor of a large machine, which seldom pays off and starves others.',
    recommendation:
      'Set max degree of parallelism to 8 or to the processors of one NUMA node, whichever is less.',
    settings: ['max degree of parallelism'],
  },
  {
    id: 'cost-threshold',
    label: 'Cost threshold for parallelism is the default',
    severity: (f) => (f.settings['cost threshold for parallelism'] === '5' ? 'info' : null),
    value: () => 'cost threshold for parallelism = 5',
    justification:
      'The default of 5 dates from much slower machines: small queries get parallel plans they do not need.',
    recommendation: 'Raise it (30 to 50 is common) and watch the parallelism waits.',
    settings: ['cost threshold for parallelism'],
  },
  {
    id: 'connections-near-limit',
    label: 'Connections near the limit',
    severity: (f) => {
      const share = connectionShare(f)
      return share === null ? null : share >= 0.95 ? 'critical' : share >= 0.8 ? 'warning' : null
    },
    value: (f) => pct((connectionShare(f) ?? 0) * 100),
    justification: 'Most of the user connections the server allows are taken; new clients will be refused.',
    recommendation: 'Close idle connections of the applications, or raise user connections.',
    settings: ['user connections'],
  },
  {
    id: 'blocking',
    label: 'Requests are blocked',
    severity: (f) =>
      f.longestBlock === null
        ? null
        : f.longestBlock > 300
          ? 'critical'
          : f.longestBlock > 30
            ? 'warning'
            : null,
    value: (f) => secs(f.longestBlock ?? 0),
    justification: 'A request has waited a long time for a lock another session holds.',
    recommendation:
      'Look at the blocking chain on the Processes page; end the session at its head if it is stuck.',
  },
  {
    id: 'idle-transaction',
    label: 'Transactions left open',
    severity: (f) =>
      f.oldestIdleTransaction === null
        ? null
        : f.oldestIdleTransaction > 3600
          ? 'warning'
          : f.oldestIdleTransaction > 300
            ? 'info'
            : null,
    value: (f) => secs(f.oldestIdleTransaction ?? 0),
    justification:
      'A session that is doing nothing has had a transaction open for a long time. It holds its locks, and the log cannot be reused past its start.',
    recommendation: 'Fix the application that leaves it open, or end the session on the Processes page.',
  },
  {
    id: 'long-running-query',
    label: 'A statement runs for a long time',
    severity: (f) => (f.longestQuery !== null && f.longestQuery > 600 ? 'info' : null),
    value: (f) => secs(f.longestQuery ?? 0),
    justification: 'A request of a client has run for more than ten minutes.',
    recommendation: 'Look at it on the Processes page and at its plan.',
  },
  {
    id: 'deadlocks',
    label: 'Deadlocks happened',
    severity: (f) => ((num(f.values['perf.deadlocks']) ?? 0) > 0 ? 'warning' : null),
    value: (f) => f.values['perf.deadlocks'] ?? '0',
    justification: 'Transactions waited on each other and the server ended one of them since it started.',
    recommendation:
      'Make the transactions take their locks in the same order; the system_health session of Extended Events records each deadlock graph.',
  },
  {
    id: 'compilations',
    label: 'Many statements are compiled',
    severity: (f) => {
      const c = compileShare(f)
      return c === null || c.batches < 10_000 ? null : c.share > 0.25 ? 'info' : null
    },
    value: (f) => pct((compileShare(f)?.share ?? 0) * 100),
    justification:
      'More than a quarter of the batches compile a plan: statements are sent with their values written in, so their plans are not reused.',
    recommendation:
      'Send parameterised statements; consider optimize for ad hoc workloads or forced parameterization.',
    settings: ['optimize for ad hoc workloads'],
  },
  {
    id: 'tempdb-files',
    label: 'tempdb has a single data file',
    severity: (f) =>
      f.tempdbDataFiles === 1 && (num(f.values['server.cpu_count']) ?? 0) > 1 ? 'info' : null,
    value: (f) => `${f.tempdbDataFiles ?? 0} file(s), ${f.values['server.cpu_count'] ?? ''} processors`,
    justification:
      'With one data file, sessions that make temporary objects contend for its allocation pages.',
    recommendation: 'Add tempdb data files of equal size, one per processor up to eight.',
  },
]

const RANK = { critical: 0, warning: 1, info: 2 } as const

export function evaluateMssql(f: AdvisorFacts): AdvisorFinding[] {
  const out: AdvisorFinding[] = []
  for (const r of RULES) {
    const severity = r.severity(f)
    if (severity === null) continue
    out.push({
      id: r.id,
      label: r.label,
      severity,
      value: r.value(f),
      justification: r.justification,
      recommendation: r.recommendation,
      ...(r.settings !== undefined ? { settings: r.settings } : {}),
    })
  }
  return out.sort((a, b) => RANK[a.severity] - RANK[b.severity])
}

const SETTINGS = [
  'max server memory (MB)',
  'max degree of parallelism',
  'cost threshold for parallelism',
  'optimize for ad hoc workloads',
  'user connections',
]

/** The facts of the server as it is, around a snapshot's values. Needs VIEW SERVER STATE. */
export async function readMssqlFacts(
  s: Session,
  values: Readonly<Record<string, string>>,
): Promise<AdvisorFacts> {
  const settings: Record<string, string> = {}
  for (const r of await mssqlRecords(
    s,
    `SELECT c.name, CONVERT(nvarchar(40), c.value_in_use) AS value FROM sys.configurations c
      WHERE c.name IN (${SETTINGS.map((n) => `N'${n}'`).join(', ')})`,
    [],
    'advisor',
  )) {
    if (r.name != null && r.value != null) settings[r.name] = r.value
  }
  const backups =
    (
      await mssqlRecords(
        s,
        "SELECT CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME('msdb.dbo.backupset', 'OBJECT', 'SELECT'), 0)) AS b, CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME('msdb.dbo.suspect_pages', 'OBJECT', 'SELECT'), 0)) AS p",
        [],
        'advisor',
      )
    )[0] ?? {}
  const dbs = await mssqlRecords(
    s,
    `SELECT d.name, CONVERT(nvarchar(1), CASE WHEN d.database_id <= 4 THEN 1 ELSE 0 END) AS sys,
            d.state_desc AS state, d.recovery_model_desc AS recovery,
            CONVERT(nvarchar(1), d.is_auto_close_on) AS auto_close, CONVERT(nvarchar(1), d.is_auto_shrink_on) AS auto_shrink,
            d.page_verify_option_desc AS page_verify,
            (SELECT CONVERT(nvarchar(30), p.cntr_value) FROM sys.dm_os_performance_counters p
              WHERE p.object_name LIKE N'%:Databases%' AND RTRIM(p.counter_name) = N'Percent Log Used'
                AND RTRIM(p.instance_name) = d.name) AS log_used${
                  backups.b === '1'
                    ? `,
            (SELECT CONVERT(nvarchar(20), DATEDIFF(second, MAX(b.backup_finish_date), GETDATE())) FROM msdb.dbo.backupset b
              WHERE b.database_name = d.name AND b.type = 'D') AS full_age,
            (SELECT CONVERT(nvarchar(20), DATEDIFF(second, MAX(b.backup_finish_date), GETDATE())) FROM msdb.dbo.backupset b
              WHERE b.database_name = d.name AND b.type = 'L') AS log_age`
                    : ''
                }
       FROM sys.databases d`,
    [],
    'advisor',
  )
  const requests =
    (
      await mssqlRecords(
        s,
        `SELECT CONVERT(nvarchar(20), MAX(CASE WHEN r.session_id <> @@SPID THEN DATEDIFF(second, r.start_time, GETDATE()) END)) AS longest,
                CONVERT(nvarchar(20), MAX(CASE WHEN r.blocking_session_id <> 0 THEN r.wait_time / 1000 END)) AS blocked,
                CONVERT(nvarchar(20), (SELECT MAX(DATEDIFF(second, t.transaction_begin_time, GETDATE()))
                   FROM sys.dm_tran_session_transactions st
                   JOIN sys.dm_tran_active_transactions t ON t.transaction_id = st.transaction_id
                   JOIN sys.dm_exec_sessions x ON x.session_id = st.session_id
                  WHERE x.status = 'sleeping' AND x.is_user_process = 1)) AS idle_tx,
                CONVERT(nvarchar(20), (SELECT COUNT(*) FROM tempdb.sys.database_files f WHERE f.type = 0)) AS tempdb_files${
                  backups.p === '1'
                    ? ',\n                CONVERT(nvarchar(20), (SELECT COUNT(*) FROM msdb.dbo.suspect_pages)) AS suspect'
                    : ''
                }
           FROM sys.dm_exec_requests r
           JOIN sys.dm_exec_sessions x ON x.session_id = r.session_id AND x.is_user_process = 1`,
        [],
        'advisor',
      )
    )[0] ?? {}
  return {
    values,
    settings,
    databases: dbs.map((d) => ({
      name: d.name ?? '',
      system: d.sys === '1',
      online: d.state === 'ONLINE',
      recovery: d.recovery ?? '',
      autoClose: d.auto_close === '1',
      autoShrink: d.auto_shrink === '1',
      pageVerify: d.page_verify ?? '',
      ...(backups.b === '1' ? { fullBackupAge: num(d.full_age), logBackupAge: num(d.log_age) } : {}),
      percentLogUsed: num(d.log_used),
    })),
    longestQuery: num(requests.longest),
    longestBlock: num(requests.blocked),
    oldestIdleTransaction: num(requests.idle_tx),
    tempdbDataFiles: num(requests.tempdb_files),
    suspectPages: backups.p === '1' ? num(requests.suspect) : null,
  }
}
