/**
 * Running sessions and locks (`engine.feature('activity')`), from `pg_stat_activity` and `pg_locks`.
 * A role without `pg_read_all_stats` sees every session but the text and state only of its own;
 * it may signal its own backends, and those of other roles with `pg_signal_backend`.
 */
import type { ActivityPort, Session } from '@bettermyadmin/engine-api/server'
import { PgEngineError } from '../errors.ts'
import { pg } from '../session.ts'
import { atLeast, major } from '../version.ts'
import { type AdminTable, adminTable, run } from './run.ts'

export interface PgActivityPort extends ActivityPort {
  cancel(s: Session, id: string): Promise<void>
  terminate(s: Session, id: string): Promise<void>
  /** The locks held and awaited, with the session and the relation of each. */
  locks(s: Session): Promise<AdminTable>
}

/** Column 0 is the pid: what `cancel` and `terminate` take. */
const sessionsSql = (v14: boolean) => `
SELECT a.pid, a.datname AS database, a.usename AS role, a.application_name AS application,
       a.client_addr AS client, a.backend_type AS backend, a.state,
       a.wait_event_type, a.wait_event,
       pg_catalog.pg_blocking_pids(a.pid)::pg_catalog.text AS blocked_by,
       a.backend_start, a.xact_start, a.query_start, a.state_change,
       pg_catalog.date_trunc('second', pg_catalog.clock_timestamp() - a.xact_start) AS xact_age,
       pg_catalog.date_trunc('second', pg_catalog.clock_timestamp() - a.query_start) AS query_age,
       a.backend_xid, a.backend_xmin, a.leader_pid,
       ${v14 ? 'a.query_id' : 'NULL::pg_catalog.int8 AS query_id'},
       a.pid = pg_catalog.pg_backend_pid() AS own,
       a.query
  FROM pg_catalog.pg_stat_activity a
 ORDER BY a.backend_type <> 'client backend', a.state = 'idle', a.query_start NULLS LAST, a.pid`

const LOCKS = `
SELECT l.pid, a.usename AS role, a.datname AS database, l.locktype, l.mode, l.granted,
       CASE WHEN l.relation IS NOT NULL AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d
                                                          WHERE d.datname = pg_catalog.current_database())
            THEN l.relation::pg_catalog.regclass::pg_catalog.text
            ELSE l.relation::pg_catalog.text END AS relation,
       l.page, l.tuple, l.virtualxid, l.transactionid, l.virtualtransaction, l.fastpath,
       l.waitstart, a.state, a.query
  FROM pg_catalog.pg_locks l
  LEFT JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
 ORDER BY l.granted, l.pid, l.locktype`

function pidOf(id: string): string {
  if (!/^[1-9][0-9]{0,9}$/.test(id)) throw new PgEngineError('other', `"${id}" is not a backend process id`)
  return id
}

async function signal(session: Session, fn: string, id: string): Promise<void> {
  // false: no such backend (it ended meanwhile). A backend of another role without the right is an error.
  const sent = (await run(session, `SELECT pg_catalog.${fn}($1::pg_catalog.int4)`, [pidOf(id)], 'activity'))
    .rows[0]?.[0]
  if (sent !== 't') {
    throw new PgEngineError('not-found', `There is no backend with the process id ${id}`)
  }
}

export function createActivityPort(): PgActivityPort {
  return {
    async sessions(session) {
      const s = pg(session)
      const t = await adminTable(s, sessionsSql(atLeast(s.identity, major(14))), [], 'activity')
      return { ...t, idColumn: 0 }
    },
    cancel: (s, id) => signal(s, 'pg_cancel_backend', id),
    terminate: (s, id) => signal(s, 'pg_terminate_backend', id),
    locks: (s) => adminTable(s, LOCKS, [], 'locks'),
  }
}
