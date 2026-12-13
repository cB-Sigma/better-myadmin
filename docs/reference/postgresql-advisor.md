# PostgreSQL: monitor charts and advisor rules

The Status page of a PostgreSQL server has two tabs besides its counters: **Monitor** and
**Advisor**. Both come from the engine's status port (`packages/engine-postgresql/src/server/admin/advisor.ts`);
the API is `GET /servers/:server/status/charts` and `GET /servers/:server/status/advisor`.

## Monitor

The page reads the status snapshot every few seconds (2, 5, 10 or 30) and draws each chart from
the last 60 readings. A *rate* is the change of a counter per second between two readings; a
*ratio* is the change of one counter as a percentage of the change of it and another.

| Chart | Series | Source |
|---|---|---|
| Connections | client connections, active, idle in transaction, maximum | `pg_stat_activity`, `max_connections` |
| Transactions per second | commits, rollbacks (rate) | `pg_stat_database` of the connection's database |
| Cache hit ratio | `blks_hit` of `blks_hit` + `blks_read` (ratio) | `pg_stat_database` |
| Rows per second | fetched, inserted, updated, deleted (rate) | `pg_stat_database` |
| Locks | held, waited for; deadlocks per second | `pg_locks`, `pg_stat_database` |
| Temporary files | bytes written per second | `pg_stat_database.temp_bytes` |
| WAL (14 and later) | bytes written per second | `pg_stat_wal` |
| Checkpoints | timed, requested (rate) | `pg_stat_checkpointer` (17), `pg_stat_bgwriter` before |
| Replication lag | largest replay lag of a standby; on a standby, its own lag | `pg_stat_replication`, `pg_last_xact_replay_timestamp()` |

## Advisor

The advisor needs the capability `status.advisor`: a superuser or a member of `pg_read_all_stats`
(otherwise other roles' sessions and the replication views are hidden and the rules would be
wrong). It lists the rules that hold, the most severe first. The counters of `pg_stat_database`
are those since the last statistics reset.

| Rule id | Holds when | Severity |
|---|---|---|
| `fsync-off` | `fsync = off` | critical |
| `autovacuum-off` | `autovacuum = off` | critical |
| `xid-wraparound` | the oldest `age(datfrozenxid)` of a database is over 1 000 000 000 (over 1 500 000 000) | warning (critical) |
| `inactive-replication-slots` | a replication slot is not active (and holds more than 10 GiB of WAL) | warning (critical) |
| `replication-lag` | the replay lag of a standby is over 30 s (over 300 s) | warning (critical) |
| `connections-near-limit` | client connections are 80 % of `max_connections` or more (95 %) | warning (critical) |
| `idle-in-transaction` | a session has been idle in a transaction for over 5 min (over 1 h) | info (warning) |
| `long-running-query` | a client's statement has run for over 10 min | info |
| `cache-hit-ratio` | after 10 000 block reads, the hit ratio of the database is under 99 % (under 90 %) | info (warning) |
| `rollback-ratio` | after 1 000 transactions, over 5 % of the database's end in a rollback | warning |
| `deadlocks` | the database has had a deadlock | warning |
| `temp-files` | the database's temporary files add up to over 1 GiB | info |
| `requested-checkpoints` | after 10 checkpoints, more were requested (WAL volume) than timed | warning |
| `dead-rows` | a table of the database has over 10 000 dead rows and they are over a fifth of its rows | warning |
| `statements-not-collected` | the extension `pg_stat_statements` is not installed in the database | info |

Each finding carries what was measured, why the rule matters, what to do, and the settings it
concerns. The thresholds are tested in `packages/engine-postgresql/test/advisor.test.ts`; that test
also checks that this table names every rule.
