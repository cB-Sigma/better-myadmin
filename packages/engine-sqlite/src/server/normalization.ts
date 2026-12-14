/**
 * The normalization wizard on SQLite (capability `structure.normalize`).
 *
 * pma: src/Normalization.php — getMoveRepeatingGroupQueries (1NF), createNewTablesFor2NF,
 * createNewTablesFor3NF, findPartialDependencies. The new table is created with the declared types
 * of its columns and its key (a key column is NOT NULL: SQLite's primary key alone would take a
 * NULL), filled by INSERT … SELECT, and the fields leave the source the way any column is dropped
 * (ddl/table.ts: in place where SQLite can, by writing the table again otherwise). All of it is
 * one transaction, so a step that fails leaves everything as it was.
 */
import type { NativeQuery, ObjectRef } from '@bettermyadmin/engine-api'
import type {
  FieldDependency,
  NormalizationPort,
  NormalizationStep,
  Session,
} from '@bettermyadmin/engine-api/server'
import { quoteSqliteName } from '@bettermyadmin/sqlite-sql'
import { sqliteTablePlan } from './catalog.ts'
import { placeOf, sqliteQueries, writable } from './ddl/place.ts'
import { runScript } from './ddl/run.ts'
import { alterTableScript, sqliteReadTable, sqliteTableValues } from './ddl/table.ts'
import { SqliteEngineError } from './errors.ts'
import { type SqliteSession, sq } from './session.ts'

const q = quoteSqliteName
const refuse = (message: string) => new SqliteEngineError('other', message)
const list = (names: readonly string[]) => names.map(q).join(', ')

async function primaryKeyOf(session: Session, container: ObjectRef): Promise<string[]> {
  const p = await sqliteTablePlan(session, container)
  return p.columns
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name)
}

/** The non-empty proper subsets of a key, smallest first, each in key order. */
export function sqliteKeyParts(key: readonly string[]): string[][] {
  const out: string[][] = []
  for (let mask = 1; mask < (1 << key.length) - 1; mask++) out.push(key.filter((_k, i) => (mask >> i) & 1))
  return out.sort((a, b) => a.length - b.length)
}

async function partialDependencies(session: Session, container: ObjectRef): Promise<FieldDependency[]> {
  const p = await sqliteTablePlan(session, container)
  const key = await primaryKeyOf(session, container)
  if (key.length < 2 || key.length > 8) return []
  const others = p.columns.map((c) => c.name).filter((n) => !key.includes(n))
  const parts = sqliteKeyParts(key)
  const distinct = (names: readonly string[]) =>
    `(SELECT count(*) FROM (SELECT DISTINCT ${list(names)} FROM ${p.qualified}))`
  const counts = [`(SELECT count(*) FROM ${p.qualified})`]
  for (const part of parts) {
    counts.push(distinct(part))
    for (const c of others) counts.push(distinct([...part, c]))
  }
  const row =
    (await sq(session).rows(`SELECT ${counts.join(',\n  ')}`, [], 'normalization partial dependencies'))[0] ??
    []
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

async function scriptOf(
  s: SqliteSession,
  step: NormalizationStep,
): Promise<{ schema: string; statements: string[] }> {
  const at = await placeOf(s, step.container)
  if (at.on?.kind !== 'table' || at.part !== null) throw refuse('Only a table can be normalized')
  const t = await sqliteReadTable(s, at.schema, at.on.name)
  if (step.target.trim() === '') throw refuse('The new table needs a name')
  const target = `${q(t.schema)}.${q(step.target)}`
  const column = (name: string) => {
    const c = t.def.columns.find((x) => x.name === name)
    if (c === undefined) throw new SqliteEngineError('not-found', `No column ${name}`)
    return c
  }
  const fieldsOf = (names: readonly string[], what: string) => {
    if (names.length === 0) throw refuse(`No ${what}`)
    if (new Set(names).size !== names.length) throw refuse(`A field is named twice among the ${what}`)
    for (const n of names) column(n)
  }
  const typed = (name: string, as = name, more = '') =>
    [q(as), column(name).type, more].filter((w) => w !== '').join(' ')
  let leave: readonly string[]
  let make: string[]
  if (step.kind === 'move-group') {
    fieldsOf(step.group, 'fields of the group')
    if (step.key.some((k) => step.group.includes(k))) throw refuse('A key field cannot be part of the group')
    if (step.key.includes(step.field)) throw refuse(`The new field ${step.field} is a key field`)
    if (step.field.trim() === '') throw refuse('The new field needs a name')
    if (step.key.length > 0) fieldsOf(step.key, 'key fields')
    const keys = step.key.map((k) => `${q(k)}, `).join('')
    const selects = step.group.map(
      (g) => `SELECT ${keys}${q(g)} AS ${q(step.field)} FROM ${t.qualified} WHERE ${q(g)} IS NOT NULL`,
    )
    make = [
      `CREATE TABLE ${target} (${[...step.key.map((k) => typed(k)), typed(step.group[0] as string, step.field)].join(', ')})`,
      `INSERT INTO ${target} (${list([...step.key, step.field])})\n${selects.join('\nUNION\n')}`,
    ]
    leave = step.group
  } else {
    fieldsOf(step.key, 'key fields')
    fieldsOf(step.dependents, 'dependent fields')
    if (step.key.some((k) => step.dependents.includes(k)))
      throw refuse('A key field cannot depend on the key')
    const all = [...step.key, ...step.dependents]
    make = [
      `CREATE TABLE ${target} (${[
        ...step.key.map((k) => typed(k, k, 'NOT NULL')),
        ...step.dependents.map((d) => typed(d)),
        `PRIMARY KEY (${list(step.key)})`,
      ].join(', ')})`,
      `INSERT INTO ${target} (${list(all)}) SELECT DISTINCT ${list(all)} FROM ${t.qualified}`,
    ]
    leave = step.dependents
  }
  const values = sqliteTableValues(t)
  const kept = t.def.columns.filter((c) => !leave.includes(c.name))
  const without = {
    ...values,
    columns: {
      list: (values.columns as { list: { map: Record<string, unknown> }[] }).list.filter((row) =>
        kept.some((c) => c.name === row.map.name),
      ),
    },
  } as typeof values
  const drop = await alterTableScript(s, t, without)
  const begin = drop.indexOf('BEGIN')
  const statements =
    begin === -1
      ? ['BEGIN', ...make, ...drop, 'COMMIT']
      : [...drop.slice(0, begin + 1), ...make, ...drop.slice(begin + 1)]
  return { schema: t.schema, statements }
}

export function createSqliteNormalizationPort(): NormalizationPort {
  return {
    primaryKey: primaryKeyOf,
    partialDependencies,
    async script(session, step): Promise<NativeQuery[]> {
      return sqliteQueries((await scriptOf(writable(session), step)).statements)
    },
    async apply(session, step): Promise<NativeQuery[]> {
      const s = writable(session)
      const { schema, statements } = await scriptOf(s, step)
      await runScript(s, statements, schema)
      return sqliteQueries(statements)
    },
  }
}
