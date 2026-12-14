/**
 * The normalization wizard on SQL Server (capability `structure.normalize`).
 *
 * pma: src/Normalization.php — getMoveRepeatingGroupQueries (1NF), createNewTablesFor2NF,
 * createNewTablesFor3NF, findPartialDependencies. MySQL's `CREATE TABLE … SELECT` becomes
 * `SELECT … INTO`, which keeps the types of the columns and whether they take NULL; a key column
 * that takes NULL is made NOT NULL before the primary key is added, which fails where a record
 * has none. A column leaves the source after its default constraint. The steps run in one
 * transaction, so a step that fails (a key with a null or a repeated value, a target that exists)
 * leaves everything as it was.
 */
import type { NativeQuery, ObjectRef } from '@bettermyadmin/engine-api'
import type { FieldDependency, NormalizationPort, NormalizationStep } from '@bettermyadmin/engine-api/server'
import {
  inDatabase,
  q,
  mssqlQn as qn,
  queries,
  refuse,
  runBatches,
  mssqlServerOf as serverOf,
} from './ddl/common.ts'
import { type ColumnState, type TableState, readTable } from './ddl/table.ts'
import { MssqlEngineError } from './errors.ts'
import { type MssqlSession, ms } from './session.ts'

async function tableOf(s: MssqlSession, container: ObjectRef): Promise<TableState> {
  serverOf(s, container)
  const [db, schema, table, ...rest] = container.path
  if (db?.kind !== 'database' || schema?.kind !== 'schema' || table?.kind !== 'table' || rest.length > 0)
    return refuse('Only a table can be normalized')
  inDatabase(s, db.name)
  return readTable(s, schema.name, table.name)
}

const primaryKeyOf = (t: TableState): string[] =>
  t.indexes.find((i) => i.primary)?.keys.map((k) => k.column) ?? []

/** The non-empty proper subsets of a key, smallest first, each in key order. */
function keyParts(key: readonly string[]): string[][] {
  const out: string[][] = []
  for (let mask = 1; mask < (1 << key.length) - 1; mask++) out.push(key.filter((_k, i) => (mask >> i) & 1))
  return out.sort((a, b) => a.length - b.length)
}

const list = (names: readonly string[]) => names.map(q).join(', ')

/** Types the server does not compare: no DISTINCT over them. */
const INCOMPARABLE = /^(text|ntext|image|xml|geometry|geography)\b/i

async function partialDependencies(s: MssqlSession, container: ObjectRef): Promise<FieldDependency[]> {
  const t = await tableOf(s, container)
  const key = primaryKeyOf(t)
  if (key.length < 2) return []
  const table = qn(t.schema, t.name)
  const others = t.columns
    .filter((c) => !key.includes(c.name) && !INCOMPARABLE.test(c.type))
    .map((c) => c.name)
  const parts = keyParts(key)
  const distinct = (names: readonly string[]) =>
    `(SELECT CONVERT(nvarchar(20), COUNT_BIG(*)) FROM (SELECT DISTINCT ${list(names)} FROM ${table}) d)`
  const counts = [`(SELECT CONVERT(nvarchar(20), COUNT_BIG(*)) FROM ${table})`]
  for (const part of parts) {
    counts.push(distinct(part))
    for (const c of others) counts.push(distinct([...part, c]))
  }
  const row =
    (await s.row(`SELECT ${counts.join(',\n  ')}`, undefined, 'normalization partial dependencies')) ?? []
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
      if (by.some((x) => x.every((k) => part.includes(k)))) continue
      decided.set(c, [...by, part])
      dependents.push(c)
    }
    if (dependents.length > 0) out.push({ determinant: part, dependents })
  }
  return out
}

function fieldsOf(t: TableState, names: readonly string[], what: string): ColumnState[] {
  if (names.length === 0) refuse(`No ${what}`)
  if (new Set(names).size !== names.length) refuse(`A field is named twice among the ${what}`)
  return names.map((n) => {
    const c = t.columns.find((x) => x.name === n)
    if (c === undefined) throw new MssqlEngineError('not-found', `No column ${n}`)
    return c
  })
}

/** The batches that take columns out of the source: their default constraints first. */
function dropColumns(t: TableState, columns: readonly ColumnState[]): string[] {
  const table = qn(t.schema, t.name)
  const defaults = columns.flatMap((c) => (c.default === null ? [] : [q(c.default.name)]))
  return [
    ...(defaults.length > 0 ? [`ALTER TABLE ${table} DROP CONSTRAINT ${defaults.join(', ')}`] : []),
    `ALTER TABLE ${table} DROP COLUMN ${columns.map((c) => q(c.name)).join(', ')}`,
  ]
}

/** The batches of a step, from the table as it is. */
export function stepBatches(t: TableState, step: NormalizationStep): string[] {
  if (step.target.trim() === '') refuse('The new table needs a name')
  const source = qn(t.schema, t.name)
  const target = qn(t.schema, step.target)
  if (step.kind === 'move-group') {
    const group = fieldsOf(t, step.group, 'fields of the group')
    if (step.key.some((k) => step.group.includes(k))) refuse('A key field cannot be part of the group')
    if (step.key.includes(step.field)) refuse(`The new field ${step.field} is a key field`)
    if (step.field.trim() === '') refuse('The new field needs a name')
    if (step.key.length > 0) fieldsOf(t, step.key, 'key fields')
    const keys = step.key.map((k) => `${q(k)}, `).join('')
    const selects = step.group.map(
      (g, i) =>
        `SELECT ${keys}${q(g)} AS ${q(step.field)}${i === 0 ? ` INTO ${target}` : ''} FROM ${source} WHERE ${q(g)} IS NOT NULL`,
    )
    return [selects.join('\nUNION\n'), ...dropColumns(t, group)]
  }
  const key = fieldsOf(t, step.key, 'key fields')
  const dependents = fieldsOf(t, step.dependents, 'dependent fields')
  if (step.key.some((k) => step.dependents.includes(k))) refuse('A key field cannot depend on the key')
  return [
    `SELECT DISTINCT ${list([...step.key, ...step.dependents])} INTO ${target} FROM ${source}`,
    ...key
      .filter((c) => !c.notNull)
      .map(
        (c) =>
          `ALTER TABLE ${target} ALTER COLUMN ${q(c.name)} ${c.type}${c.collation !== null ? ` COLLATE ${c.collation}` : ''} NOT NULL`,
      ),
    `ALTER TABLE ${target} ADD PRIMARY KEY (${list(step.key)})`,
    ...dropColumns(t, dependents),
  ]
}

export function createMssqlNormalizationPort(): NormalizationPort {
  const script = async (s: MssqlSession, step: NormalizationStep) =>
    stepBatches(await tableOf(s, step.container), step)
  return {
    primaryKey: async (session, container) => primaryKeyOf(await tableOf(ms(session), container)),
    partialDependencies: (session, container) => partialDependencies(ms(session), container),
    script: async (session, step): Promise<NativeQuery[]> => queries(await script(ms(session), step)),
    async apply(session, step) {
      const s = ms(session)
      if (s.conn.inTransaction)
        throw new MssqlEngineError(
          'conflict',
          'The session has an open transaction: commit or roll it back first',
        )
      const batches = await script(s, step)
      await runBatches(s, batches, 'normalization')
      return queries(batches)
    },
  }
}

// Under names of this engine: another engine exports helpers of the same name for its own SQL.
export const mssqlKeyParts = keyParts
