import type { Cell, ColumnMeta } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import type { Param } from '../conn.ts'
import { MssqlEngineError, normaliseMssqlError } from '../errors.ts'
import { type MssqlSession, ms } from '../session.ts'

/** A result as a table of cells, for pages that show what the server answered. */
export interface AdminTable {
  columns: ColumnMeta[]
  rows: Cell[][]
}

/** A row by column name; every value is the server's text. */
export type TextRecord = Record<string, string | null>

/** Throws what the server answered in neutral form, so a caller reads `engineError.kind`. */
export function rethrowMssql(e: unknown, statement: string): never {
  if (e instanceof MssqlEngineError) throw e
  const n = normaliseMssqlError(e, statement)
  if (n === null) throw e
  throw new MssqlEngineError(n.kind, n.message, n)
}

/** One query's last result with its columns; a server error is thrown as a `MssqlEngineError`. */
export async function mssqlAdminTable(
  session: Session | MssqlSession,
  text: string,
  params: readonly Param[] = [],
  label = 'admin',
): Promise<AdminTable> {
  const s = ms(session as Session)
  try {
    return await s.table(text, params.length > 0 ? params : undefined, label)
  } catch (e) {
    rethrowMssql(e, text)
  }
}

/** The rows of one query by column name. */
export async function mssqlRecords(
  session: Session | MssqlSession,
  text: string,
  params: readonly Param[] = [],
  label = 'admin',
): Promise<TextRecord[]> {
  const t = await mssqlAdminTable(session, text, params, label)
  return t.rows.map((row) => {
    const out: TextRecord = {}
    t.columns.forEach((c, i) => {
      const v = row[i]
      out[c.name] = typeof v === 'string' ? v : v === null || v === undefined ? null : String(v)
    })
    return out
  })
}

/** One statement for its effect; `logAs` is what the statement log mssqlRecords in place of a secret. */
export async function exec(
  session: Session | MssqlSession,
  text: string,
  label = 'admin',
  logAs?: string,
): Promise<void> {
  const s = ms(session as Session)
  try {
    await s.exec(text, undefined, label, logAs)
  } catch (e) {
    rethrowMssql(e, logAs ?? text)
  }
}

/**
 * Statements that belong together, in one transaction when there is more than one and the
 * session is not in one already. Statements SQL Server refuses inside a transaction (`ALTER
 * DATABASE`, `RECONFIGURE` with some options) are sent with `atomic: false`.
 */
export async function mssqlRunAll(
  session: Session,
  statements: readonly string[],
  label: string,
  opts: { logAs?: readonly string[]; atomic?: boolean } = {},
): Promise<void> {
  const s = ms(session)
  if (statements.length === 0) return
  const own = (opts.atomic ?? true) && statements.length > 1 && !s.conn.inTransaction
  if (own) await exec(s, 'BEGIN TRANSACTION', label)
  try {
    for (const [i, text] of statements.entries()) {
      const shown = opts.logAs?.[i]
      await exec(s, text, label, shown !== undefined && shown !== text ? shown : undefined)
    }
    if (own) await exec(s, 'COMMIT TRANSACTION', label)
  } catch (e) {
    if (own && s.conn.inTransaction)
      await s.conn.exec('IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION').catch(() => {})
    throw e
  }
}

/** True when the server's answer for a bit or a count is set. */
export const isSet = (v: string | null | undefined): boolean =>
  v !== null && v !== undefined && v !== '0' && v !== ''

/** Whether the login of the session holds a server permission (`VIEW SERVER STATE`, …). */
export async function hasServerPermission(session: Session, permission: string): Promise<boolean> {
  const r = await ms(session).row(
    'SELECT CONVERT(int, ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, @p0), 0))',
    [permission],
    'permissions',
  )
  return r?.[0] === '1'
}
