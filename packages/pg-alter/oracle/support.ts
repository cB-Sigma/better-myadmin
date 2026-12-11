/**
 * The oracle of the change planner: a database is built in state A and another directly in state B;
 * the plan from A to B is applied to the first, and the server's own `pg_dump --schema-only` must
 * then print the same text for both (the normalisation is the one pg-ddl's oracle uses).
 */
import { expect, it } from 'vitest'
import { connect, rawQuery, rawScript } from '../../../tests/pg/support/client.ts'
import { createDatabase, dropDatabase } from '../../../tests/pg/support/database.ts'
import { firstDifference, pgDumpSchema } from '../../../tests/pg/support/dump.ts'
import { pgTarget } from '../../../tests/pg/support/target.ts'
import { snapshotOf, withConnection } from '../../pg-ddl/oracle/support.ts'
import type { DbObject, Snapshot } from '../../pg-ddl/src/index.ts'
import {
  type ApplyReport,
  type ColumnRename,
  type ObjectRename,
  type Plan,
  type PlanOptions,
  align,
  apply,
  objectIdentity,
  plan,
  planOnServer,
} from '../src/index.ts'

export const MAJOR = pgTarget().major

export interface Scenario {
  name: string
  /** run in both databases first */
  setup?: string
  /** state A, after `setup` */
  from: string
  /** state B, after `setup` */
  to: string
  /** objects that keep their identity under a new name, as `objectIdentity` values */
  renames?: ObjectRename[]
  /** columns that keep their data under a new name: `schema.table`, old, new */
  columnRenames?: Array<[table: string, from: string, to: string]>
  /** USING expressions, by `schema.table.column` */
  using?: Record<string, string>
  options?: Partial<Omit<PlanOptions, 'versionNum' | 'using' | 'columnRenames'>>
  /** the lowest major the scenario is for (default 15) */
  min?: number
  /** plan from the two snapshots alone, without asking the server about the renames */
  pure?: boolean
  /** rows for database A, loaded before the plan is applied */
  rows?: string
  /** a query and what it must return in A after the plan, as text */
  keeps?: [sql: string, value: string]
  /** more to check on the plan */
  check?: (plan: Plan) => void
  /** substrings the plan's refusals must contain; the dumps are then not compared unless `to` is reached */
  refused?: string[]
}

export async function run(database: string, sql: string): Promise<void> {
  if (sql.trim() === '') return
  const client = await connect({ database, role: 'super' })
  try {
    await rawScript(client, sql)
  } finally {
    await client.end()
  }
}

export async function value(database: string, sql: string): Promise<string> {
  const client = await connect({ database, role: 'super' })
  try {
    const r = await rawQuery(client, sql)
    return r.rows.map((row) => row.join('|')).join('\n')
  } finally {
    await client.end()
  }
}

export interface Outcome {
  plan: Plan
  report: ApplyReport
  before: Snapshot
  a: string
  b: string
}

const tableKey = (objects: DbObject[], name: string): string => {
  const o = objects.find((x) => (x.kind === 'table' || x.kind === 'type') && `${x.schema}.${x.name}` === name)
  if (!o) throw new Error(`no table or type ${name} in state A`)
  return o.key
}

/** Builds both states, plans, applies; leaves the two databases for the caller to compare and drop. */
export async function transition(s: Scenario): Promise<Outcome> {
  const a = await createDatabase('alter_a')
  const b = await createDatabase('alter_b')
  await run(a, `${s.setup ?? ''}\n${s.from}`)
  await run(b, `${s.setup ?? ''}\n${s.to}`)
  if (s.rows) await run(a, s.rows)
  const before = await snapshotOf(a)
  const wanted = await snapshotOf(b)
  const desired = align(before.objects, wanted.objects, s.renames ?? [])
  const columnRenames: ColumnRename[] = (s.columnRenames ?? []).map(([table, from, to]) => ({
    object: tableKey(before.objects, table),
    from,
    to,
  }))
  const using: Record<string, string> = {}
  for (const [path, expr] of Object.entries(s.using ?? {})) {
    const at = path.lastIndexOf('.')
    using[`${tableKey(before.objects, path.slice(0, at))}.${path.slice(at + 1)}`] = expr
  }
  const options = { ...s.options, columnRenames, using }
  const renaming = (s.renames?.length ?? 0) > 0 || columnRenames.length > 0
  const planned =
    renaming && !s.pure
      ? await withConnection(a, (conn) => planOnServer(conn, desired, options))
      : plan(before.objects, desired, { ...options, versionNum: before.versionNum })
  const report = await withConnection(a, (conn) => apply(conn, planned))
  return { plan: planned, report, before, a, b }
}

const show = (p: Plan): string =>
  [
    ...p.statements.map((x) => `${x.sql};  -- ${x.safety.join(', ')}`),
    ...p.warnings.map((w) => `-- warning: ${w}`),
    ...p.refused.map((w) => `-- refused: ${w}`),
  ].join('\n')

/** One test per scenario: plan, apply, and compare the two dumps. */
export function scenarios(list: Scenario[]): void {
  for (const s of list) {
    it.skipIf(MAJOR < (s.min ?? 15))(s.name, async () => {
      const o = await transition(s)
      try {
        if (!o.report.ok)
          throw new Error(
            `the plan failed at statement ${o.report.failed?.index}: ${o.report.failed?.message}\n${show(o.plan)}`,
          )
        if (s.refused) {
          for (const text of s.refused)
            expect(o.plan.refused.join('\n'), `refusals of:\n${show(o.plan)}`).toContain(text)
          return
        }
        expect(o.plan.refused, show(o.plan)).toEqual([])
        const [da, db] = await Promise.all([
          pgDumpSchema(o.a, { owners: true }),
          pgDumpSchema(o.b, { owners: true }),
        ])
        const diff = firstDifference(da, db)
        if (diff !== null) throw new Error(`${diff}\n--- the plan\n${show(o.plan)}`)
        // every statement says what it costs
        for (const st of o.plan.statements) {
          expect(st.safety.length, st.sql).toBeGreaterThan(0)
          expect(st.note, st.sql).not.toBe('')
        }
        if (s.keeps) expect(await value(o.a, s.keeps[0]), show(o.plan)).toBe(s.keeps[1])
        s.check?.(o.plan)
        // planning again from the result finds nothing left to do
        const again = await snapshotOf(o.a)
        const wanted = await snapshotOf(o.b)
        const rest = plan(again.objects, align(again.objects, wanted.objects), {
          versionNum: again.versionNum,
        })
        expect(
          rest.statements.map((x) => x.sql),
          'a second plan from the result',
        ).toEqual([])
      } finally {
        await dropDatabase(o.a)
        await dropDatabase(o.b)
      }
    })
  }
}

export { objectIdentity }
export const sqlOf = (p: Plan): string[] => p.statements.map((x) => x.sql)
