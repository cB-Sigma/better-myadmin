/**
 * Sessions, requests and locks (`engine.feature('activity')`), from the dynamic management views.
 * A login without VIEW SERVER STATE sees its own session only: the server filters the views, the
 * page shows what it was given. KILL needs ALTER ANY CONNECTION; there is no way to stop another
 * session's statement without ending the session, so there is no `cancel`.
 */
import type { ActivityPort, Session } from '@bettermyadmin/engine-api/server'
import { MssqlEngineError } from '../errors.ts'
import { type AdminTable, exec, hasServerPermission, mssqlAdminTable } from './run.ts'

/** What a login without VIEW SERVER STATE is told instead of the server's refusal. */
export const NEEDS_SERVER_STATE = 'This needs the VIEW SERVER STATE permission, which the login does not have'

export interface MssqlActivityPort extends ActivityPort {
  terminate(s: Session, id: string): Promise<void>
  locks(s: Session): Promise<AdminTable>
}

/**
 * Column 0 is the session id: what `terminate` takes. `blocked_by` is the session this one waits
 * for, `blocking` how many wait for this one: together they are the blocking chains. Without VIEW
 * SERVER STATE the server refuses dm_exec_connections and dm_exec_sql_text even for the login's own
 * sessions, so `client` and `query` are empty then.
 */
export const sessionsSql = (serverState: boolean): string => `
SELECT s.session_id,
       DB_NAME(COALESCE(r.database_id, s.database_id)) AS [database],
       s.login_name AS login, s.host_name AS host, s.program_name AS application,
       ${serverState ? 'c.client_net_address' : 'CONVERT(nvarchar(48), NULL)'} AS client, s.status, r.status AS request_status, r.command,
       r.wait_type, r.wait_time AS wait_ms, r.wait_resource,
       NULLIF(r.blocking_session_id, 0) AS blocked_by,
       (SELECT COUNT(*) FROM sys.dm_exec_requests b WHERE b.blocking_session_id = s.session_id) AS blocking,
       s.open_transaction_count AS open_transactions,
       s.login_time, s.last_request_start_time, r.start_time,
       DATEDIFF(second, r.start_time, SYSDATETIME()) AS running_s,
       r.cpu_time AS cpu_ms, r.logical_reads, r.reads, r.writes,
       CONVERT(decimal(5, 1), NULLIF(r.percent_complete, 0)) AS percent_complete,
       s.transaction_isolation_level AS isolation_level,
       CONVERT(bit, CASE WHEN s.session_id = @@SPID THEN 1 ELSE 0 END) AS own,
       CONVERT(bit, s.is_user_process) AS user_process,
       ${serverState ? 't.text' : 'CONVERT(nvarchar(max), NULL)'} AS query
  FROM sys.dm_exec_sessions s
  LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id${
    serverState
      ? `
  LEFT JOIN sys.dm_exec_connections c ON c.session_id = s.session_id AND c.parent_connection_id IS NULL
  OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t`
      : ''
  }
 ORDER BY s.is_user_process DESC, CASE WHEN r.session_id IS NULL THEN 1 ELSE 0 END,
          r.start_time, s.session_id`

export const LOCKS = `
SELECT l.request_session_id AS session_id, s.login_name AS login,
       DB_NAME(l.resource_database_id) AS [database], l.resource_type,
       CASE WHEN l.resource_type = 'OBJECT'
            THEN OBJECT_SCHEMA_NAME(l.resource_associated_entity_id, l.resource_database_id) + N'.'
                 + OBJECT_NAME(l.resource_associated_entity_id, l.resource_database_id)
            WHEN l.resource_type IN ('PAGE', 'KEY', 'RID', 'HOBT') AND l.resource_database_id = DB_ID()
            THEN (SELECT OBJECT_SCHEMA_NAME(p.object_id) + N'.' + OBJECT_NAME(p.object_id)
                    FROM sys.partitions p WHERE p.hobt_id = l.resource_associated_entity_id)
       END AS object,
       l.resource_description, l.request_mode AS mode, l.request_status AS status,
       CONVERT(bit, CASE WHEN l.request_status = 'GRANT' THEN 1 ELSE 0 END) AS granted,
       w.blocking_session_id AS blocked_by, w.wait_duration_ms AS wait_ms
  FROM sys.dm_tran_locks l
  LEFT JOIN sys.dm_exec_sessions s ON s.session_id = l.request_session_id
  LEFT JOIN sys.dm_os_waiting_tasks w ON w.resource_address = l.lock_owner_address
 WHERE l.resource_type <> 'DATABASE' OR l.request_status <> 'GRANT'
 ORDER BY CASE WHEN l.request_status = 'GRANT' THEN 1 ELSE 0 END, l.request_session_id, l.resource_type`

/** A session id as KILL takes it. */
export function sessionIdOf(id: string): string {
  if (!/^[1-9][0-9]{0,5}$/.test(id))
    throw new MssqlEngineError('invalid-value', `"${id}" is not a session id`)
  return id
}

export function createMssqlActivityPort(): MssqlActivityPort {
  return {
    async sessions(s) {
      const full = await hasServerPermission(s, 'VIEW SERVER STATE')
      return { ...(await mssqlAdminTable(s, sessionsSql(full), [], 'activity')), idColumn: 0 }
    },
    async terminate(s, id) {
      await exec(s, `KILL ${sessionIdOf(id)}`, 'activity')
    },
    async locks(s) {
      if (!(await hasServerPermission(s, 'VIEW SERVER STATE')))
        throw new MssqlEngineError('permission', NEEDS_SERVER_STATE)
      return mssqlAdminTable(s, LOCKS, [], 'locks')
    },
  }
}
