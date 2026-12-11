/**
 * Planning against a live database. Renames change how the server writes every definition that
 * names the renamed object, so the plan is made in two steps: the renames are run inside a
 * transaction that is rolled back, the database is read again as it looks after them, and the rest
 * is planned from there. Nothing is changed.
 */
import {
  type DbObject,
  type DdlConnection,
  type Snapshot,
  type SnapshotScope,
  snapshot,
} from '@bettermyadmin/pg-ddl'
import { Phase } from './context.ts'
import { plan } from './plan.ts'
import type { Plan, PlanOptions } from './types.ts'

export interface ServerPlanOptions extends Omit<PlanOptions, 'versionNum'> {
  scope?: SnapshotScope
  /** the current state, when the caller has just read it (with the same scope) */
  before?: Snapshot
}

/**
 * `desired` holds the keys of the current objects it stands for (see `align`); `conn` must be one
 * session. The plan's renames come first and are exactly the statements that were tried.
 */
export async function planOnServer(
  conn: DdlConnection,
  desired: DbObject[],
  options: ServerPlanOptions = {},
): Promise<Plan> {
  const { scope = {}, before: given, ...rest } = options
  const before = given ?? (await snapshot(conn, scope))
  const opts: PlanOptions = { ...rest, versionNum: before.versionNum }
  const first = plan(before.objects, desired, opts)
  const renames = first.statements.filter((s) => renameStatement(s.sql))
  if (renames.length === 0) return first
  let after: DbObject[]
  await conn.query('BEGIN')
  try {
    for (const s of renames) await conn.query(s.sql)
    after = (await snapshot(conn, scope, { transaction: false })).objects
  } finally {
    await conn.query('ROLLBACK')
  }
  const second = plan(after, desired, { ...opts, columnRenames: [] })
  return {
    statements: [
      ...renames,
      ...second.statements.filter((s) => !renameStatement(s.sql) || !renames.some((r) => r.sql === s.sql)),
    ],
    warnings: second.warnings,
    refused: second.refused,
  }
}

const renameStatement = (sql: string): boolean =>
  /^ALTER [A-Z ]+ .* (RENAME TO|RENAME COLUMN|RENAME CONSTRAINT|RENAME VALUE|RENAME ATTRIBUTE|SET SCHEMA) /.test(
    sql,
  ) && !sql.includes('\n')

export { Phase }
