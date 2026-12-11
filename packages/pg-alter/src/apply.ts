/**
 * Running a plan. Statements that can share a transaction do: a run of them is all or nothing. A
 * statement that cannot run in a transaction block is sent on its own, after what precedes it has
 * been committed. When something fails, the report says what is in the database now.
 */
import type { DdlConnection } from '@bettermyadmin/pg-ddl'
import { type Plan, TRANSACTIONAL } from './types.ts'

export interface ApplyReport {
  ok: boolean
  /** indexes of the statements whose effect is in the database */
  done: number[]
  /** the statement that failed, and the server's message */
  failed: { index: number; sql: string; message: string } | null
  /** statements that ran and were taken back with the failed one's transaction */
  rolledBack: number[]
  /** statements that were not reached */
  pending: number[]
  /** what to look at when a failure left something behind */
  advice: string | null
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** `conn` must be one session (not a pool): BEGIN and COMMIT have to reach the same backend. */
export async function apply(conn: DdlConnection, plan: Pick<Plan, 'statements'>): Promise<ApplyReport> {
  const statements = plan.statements
  const report: ApplyReport = { ok: true, done: [], failed: null, rolledBack: [], pending: [], advice: null }
  const fail = (index: number, e: unknown, rolledBack: number[]) => {
    const sql = statements[index]?.sql ?? ''
    report.ok = false
    report.failed = { index, sql, message: message(e) }
    report.rolledBack = rolledBack
    for (let i = index + 1; i < statements.length; i++) report.pending.push(i)
    const concurrent = /^(CREATE (UNIQUE )?INDEX|REINDEX)\b.*\bCONCURRENTLY\b/.test(sql)
    report.advice =
      report.done.length === 0 && !concurrent
        ? 'Nothing was changed.'
        : `${report.done.length} of ${statements.length} statements are in effect; the rest was not run${rolledBack.length > 0 ? `, and ${rolledBack.length} were rolled back with the failed one` : ''}.${concurrent ? ' A build with CONCURRENTLY that fails leaves an INVALID index behind: drop it before trying again.' : ''} Plan again from the current state to continue.`
  }

  let i = 0
  while (i < statements.length) {
    const s = statements[i]
    if (s === undefined) break
    if (!TRANSACTIONAL(s)) {
      try {
        await conn.query(s.sql)
        report.done.push(i)
      } catch (e) {
        fail(i, e, [])
        return report
      }
      i++
      continue
    }
    let end = i
    while (end < statements.length && TRANSACTIONAL(statements[end] as (typeof statements)[number])) end++
    const ran: number[] = []
    await conn.query('BEGIN')
    try {
      for (let k = i; k < end; k++) {
        try {
          await conn.query((statements[k] as (typeof statements)[number]).sql)
          ran.push(k)
        } catch (e) {
          await conn.query('ROLLBACK')
          fail(k, e, ran)
          return report
        }
      }
      await conn.query('COMMIT')
      report.done.push(...ran)
    } catch (e) {
      await conn.query('ROLLBACK').catch(() => {})
      fail(end - 1, e, ran.slice(0, -1))
      return report
    }
    i = end
  }
  return report
}
