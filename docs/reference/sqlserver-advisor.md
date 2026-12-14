# SQL Server: monitor charts and advisor rules

The Status page of a SQL Server has two tabs besides its counters: **Monitor** and **Advisor**.
Both come from the engine's status port (`packages/engine-mssql/src/server/admin/advisor.ts`); the
API is `GET /servers/:server/status/charts` and `GET /servers/:server/status/advisor`.

Everything on the page except the version and the start time comes from the dynamic management
views, which need the **VIEW SERVER STATE** permission. A login without it sees the version, the
start time and a note saying which permission is missing; the advisor and the statement statistics
are not offered to it.

## Monitor

The page reads the status snapshot every few seconds (2, 5, 10 or 30) and draws each chart from
the last 60 readings. A *rate* is the change of a counter per second between two readings. The
counters of `sys.dm_os_performance_counters` whose names end in `/sec` are totals since the server
started; the page turns them into rates.

| Chart | Series | Source |
|---|---|---|
| Connections | client connections, active requests, blocked requests, idle in transaction | `sys.dm_exec_sessions`, `sys.dm_exec_requests` |
| Batches per second | batch requests, compilations, recompilations (rate) | SQL Statistics counters |
| Transactions per second | all databases, the connection's database (rate) | Databases counters |
| Cache hit ratio | buffer cache hit ratio | Buffer Manager counters |
| Page life expectancy | seconds a page stays in the buffer pool | Buffer Manager counters |
| Pages per second | read, written, lazy writes (rate) | Buffer Manager counters |
| Locks | lock waits, lock timeouts, deadlocks (rate) | Locks counters (`_Total`) |
| Waits | lock, data file I/O, log write, parallelism and signal (processor) waits in ms per second | `sys.dm_os_wait_stats`, idle waits left out |
| Log | bytes flushed per second for the connection's database | Databases counters |

## Advisor

The advisor needs the capability `status.advisor` (VIEW SERVER STATE). It lists the rules that
hold, the most severe first. The counters are those since the server started. Backup history and
suspect pages are read from `msdb` when the login may read `msdb.dbo.backupset` and
`msdb.dbo.suspect_pages`; otherwise the rules that need them say nothing. System databases and
databases that are not online are not judged by the per-database rules.

| Rule id | Holds when | Severity |
|---|---|---|
| `suspect-pages` | `msdb.dbo.suspect_pages` has rows | critical |
| `log-nearly-full` | the log of a database is over 75 % used (over 90 %) | warning (critical) |
| `no-full-backup` | a user database has had no full backup in 7 days, or never | warning |
| `no-log-backup` | a user database in FULL or BULK_LOGGED recovery that has a full backup has had no log backup in a day | warning |
| `page-verify` | a user database's `PAGE_VERIFY` is not `CHECKSUM` | warning |
| `auto-shrink` | a user database has `AUTO_SHRINK ON` | warning |
| `auto-close` | a user database has `AUTO_CLOSE ON` | warning |
| `memory-grants-pending` | a query waits for a memory grant | warning |
| `page-life-expectancy` | page life expectancy is under 300 s | warning |
| `cache-hit-ratio` | the buffer cache hit ratio is under 95 % (under 90 %) | info (warning) |
| `max-server-memory` | `max server memory (MB)` is the default 2147483647 | info |
| `maxdop` | `max degree of parallelism` is 0 on a server with more than 8 processors | info |
| `cost-threshold` | `cost threshold for parallelism` is the default 5 | info |
| `connections-near-limit` | client connections are 80 % of `user connections` or more (95 %) | warning (critical) |
| `blocking` | a request has been blocked for over 30 s (over 300 s) | warning (critical) |
| `idle-transaction` | a sleeping session has had a transaction open for over 5 min (over 1 h) | info (warning) |
| `long-running-query` | a client's request has run for over 10 min | info |
| `deadlocks` | the server has had a deadlock since it started | warning |
| `compilations` | after 10 000 batches, over a quarter of them compiled a plan | info |
| `tempdb-files` | tempdb has one data file on a server with more than one processor | info |

Each finding carries what was measured, why the rule matters, what to do, and the settings it
concerns. The thresholds are tested in `packages/engine-mssql/test/advisor.test.ts`; that test also
checks that this table names every rule.
