/**
 * The normalization wizard on PostgreSQL (capability `structure.normalize`).
 *
 * pma: src/Normalization.php — getMoveRepeatingGroupQueries (1NF), createNewTablesFor2NF,
 * createNewTablesFor3NF, findPartialDependencies. MySQL's `CREATE TABLE … SELECT` becomes
 * `CREATE TABLE … AS SELECT`, which keeps the types of the columns (with their length and
 * precision); the steps run in one transaction, so a step that fails (a key with a null or a
 * repeated value, a target that exists) leaves everything as it was.
 */
import type { NativeQuery, ObjectRef } from '@bettermyadmin/engine-api'
import type {
  FieldDependency,
  NormalizationPort,
  NormalizationStep,
  Session,
} from '@bettermyadmin/engine-api/server'
import { quoteIdentAlways } from '@bettermyadmin/pg-sql'
import { PG_SQL } from '../descriptor/index.ts'
import { relation } from './catalog.ts'
import { type RelationPlan, planRelation } from './data.ts'
import { PgEngineError } from './errors.ts'
import { type PgSession, pg } from './session.ts'

const refuse = (message: string) => new PgEngineError('other', message)

async function primaryKeyOf(s: PgSession, container: ObjectRef): Promise<string[]> {
  const rel = await relation(s, container)
  const rows = await s.rows(
    `SELECT a.attname
       FROM pg_catalog.pg_index i
       CROSS JOIN LATERAL pg_catalog.unnest(i.indkey) WITH ORDINALITY AS k(attnum, n)
       JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      WHERE i.indrelid = $1::pg_catalog.oid AND i.indisprimary
      ORDER BY k.n`,
    [rel.oid],
    'normalization primary key',
  )
  return rows.map((r) => r[0] as string)
}

/** The non-empty proper subsets of a key, smallest first, each in key order. */
export function keyParts(key: readonly string[]): string[][] {
  const out: string[][] = []
  for (let mask = 1; mask < (1 << key.length) - 1; mask++) out.push(key.filter((_k, i) => (mask >> i) & 1))
  return out.sort((a, b) => a.length - b.length)
}

const list = (names: readonly string[]) => names.map(quoteIdentAlways).join(', ')

async function partialDependencies(s: PgSession, container: ObjectRef): Promise<FieldDependency[]> {
  const plan = await planRelation(s, container)
  const key = await primaryKeyOf(s, container)
  if (key.length < 2) return []
  const others = plan.columns.map((c) => c.name).filter((n) => !key.includes(n))
  const parts = keyParts(key)
  const distinct = (names: readonly string[]) =>
    `(SELECT pg_catalog.count(*) FROM (SELECT DISTINCT ${list(names)} FROM ${plan.qualified}) d)::pg_catalog.text`
  const counts = [`(SELECT pg_catalog.count(*) FROM ${plan.qualified})::pg_catalog.text`]
  for (const part of parts) {
    counts.push(distinct(part))
    for (const c of others) counts.push(distinct([...part, c]))
  }
  const row =
    (await s.rows(`SELECT ${counts.join(',\n  ')}`, [], 'normalization partial dependencies'))[0] ?? []
  if (Number(row[0]) === 0) return []
  const out: FieldDependency[] = []
  const decided = new Map<string, string[][]>()
  let at = 1
  for (const part of parts) {
    const own = Number(row[at++])
    const dependents: string[] = []
    for (const c of others) {
      const together = Number(row[at++])
      if (together !== own) continue
      // a smaller part that decides it already says so
      const by = decided.get(c) ?? []
      if (by.some((p) => p.every((k) => part.includes(k)))) continue
      decided.set(c, [...by, part])
      dependents.push(c)
    }
    if (dependents.length > 0) out.push({ determinant: part, dependents })
  }
  return out
}

function fieldsOf(plan: RelationPlan, names: readonly string[], what: string): void {
  if (names.length === 0) throw refuse(`No ${what}`)
  if (new Set(names).size !== names.length) throw refuse(`A field is named twice among the ${what}`)
  for (const n of names) if (!plan.byName.has(n)) throw new PgEngineError('not-found', `No column ${n}`)
}

async function scriptOf(s: PgSession, step: NormalizationStep): Promise<NativeQuery[]> {
  const rel = await relation(s, step.container)
  if (rel.relkind !== 'r' && rel.relkind !== 'p') throw refuse('Only a table can be normalized')
  const plan = await planRelation(s, step.container)
  if (step.target.trim() === '') throw refuse('The new table needs a name')
  const target = `${quoteIdentAlways(rel.schema)}.${quoteIdentAlways(step.target)}`
  const q = (text: string): NativeQuery => ({ language: PG_SQL, text })
  if (step.kind === 'move-group') {
    fieldsOf(plan, step.group, 'fields of the group')
    if (step.key.some((k) => step.group.includes(k))) throw refuse('A key field cannot be part of the group')
    if (step.key.includes(step.field)) throw refuse(`The new field ${step.field} is a key field`)
    if (step.field.trim() === '') throw refuse('The new field needs a name')
    if (step.key.length > 0) fieldsOf(plan, step.key, 'key fields')
    const keys = step.key.map((k) => `${quoteIdentAlways(k)}, `).join('')
    const selects = step.group.map(
      (g) =>
        `SELECT ${keys}${quoteIdentAlways(g)} AS ${quoteIdentAlways(step.field)} FROM ${plan.qualified} WHERE ${quoteIdentAlways(g)} IS NOT NULL`,
    )
    return [
      q(`CREATE TABLE ${target} AS\n${selects.join('\nUNION\n')}`),
      q(
        `ALTER TABLE ${plan.qualified} ${step.group.map((g) => `DROP COLUMN ${quoteIdentAlways(g)}`).join(', ')}`,
      ),
    ]
  }
  fieldsOf(plan, step.key, 'key fields')
  fieldsOf(plan, step.dependents, 'dependent fields')
  if (step.key.some((k) => step.dependents.includes(k))) throw refuse('A key field cannot depend on the key')
  return [
    q(
      `CREATE TABLE ${target} AS SELECT DISTINCT ${list([...step.key, ...step.dependents])} FROM ${plan.qualified}`,
    ),
    q(`ALTER TABLE ${target} ADD PRIMARY KEY (${list(step.key)})`),
    q(
      `ALTER TABLE ${plan.qualified} ${step.dependents.map((d) => `DROP COLUMN ${quoteIdentAlways(d)}`).join(', ')}`,
    ),
  ]
}

async function applyStep(s: PgSession, step: NormalizationStep): Promise<NativeQuery[]> {
  if (s.txStatus !== 'I') {
    throw new PgEngineError('conflict', 'The session has an open transaction: commit or roll it back first')
  }
  const statements = await scriptOf(s, step)
  await s.q('BEGIN', [], 'normalization')
  try {
    for (const st of statements) await s.q(st.text, [], 'normalization')
    await s.q('COMMIT', [], 'normalization')
  } catch (e) {
    await s.q('ROLLBACK', [], 'normalization').catch(() => {})
    throw e
  }
  return statements
}

export function createNormalizationPort(): NormalizationPort {
  return {
    primaryKey: (session: Session, container) => primaryKeyOf(pg(session), container),
    partialDependencies: (session: Session, container) => partialDependencies(pg(session), container),
    script: (session: Session, step) => scriptOf(pg(session), step),
    apply: (session: Session, step) => applyStep(pg(session), step),
  }
}
