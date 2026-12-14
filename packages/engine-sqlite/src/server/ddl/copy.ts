/**
 * Copies of a table (capability `structure.duplicate`): under another name, into another schema of
 * the connection, or into another database file of the server; with its records, its structure
 * only, or its records only into a table that is there.
 *
 * The structure is the table's own CREATE statement under the new name, so everything written in
 * it is copied: types, defaults, generated columns, keys, checks and references (a reference of
 * the table to itself still names the source), or without its references when they are not wanted.
 * Its indexes are made again, under names of their own where the copy stays in the schema; its
 * triggers only when asked for, with their statements as written. The records keep their rowids.
 *
 * In another file the references of the copy name tables of that file, which may not be there or
 * hold other records. The records are copied with `foreign_keys` off and checked before COMMIT
 * (`foreign_key_check`): a copy whose records would refer to nothing is rolled back.
 *
 * Another database file is reached the one way the engine reaches any file: by its name in the
 * server's rules, as the person of the session has them. The connection process attaches the file
 * the rules resolve that name to (worker.ts), read-only when the rules say so, and the copy is
 * refused before anything runs when the person may not change that database.
 */
import type { PropertySpec } from '@bettermyadmin/engine-api'
import type { DdlPort, ObjectCopy, Session } from '@bettermyadmin/engine-api/server'
import {
  quoteSqliteName,
  quoteSqliteString,
  withCreatedName,
  withOnTable,
  writeCreateTable,
} from '@bettermyadmin/sqlite-sql'
import { schemasOf } from '../catalog.ts'
import { errorOfFileRule } from '../errors.ts'
import { FileRuleError, resolveDatabase } from '../files.ts'
import type { SqliteSession } from '../session.ts'
import { placeOf, sqliteQueries, writable } from './place.ts'
import { runScript } from './run.ts'
import { type TableState, refuseChange, sqliteReadTable, unit } from './table.ts'

const q = quoteSqliteName
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** The schema name another database file is attached under for the time of a copy. */
const ALIAS = 'bma_copy_target'

const flag = (name: string, label: string, on: boolean, help?: string): PropertySpec => ({
  name,
  label,
  type: 'boolean',
  default: String(on),
  ...(help === undefined ? {} : { help }),
})

const OPTIONS: readonly PropertySpec[] = [
  flag('dropTarget', 'Drop the target table first if it exists', false),
  flag(
    'foreignKeys',
    'Foreign keys',
    true,
    'Without them the copy refers to no other table. In another database they name the tables of that database.',
  ),
  flag('indexes', 'Indexes', true),
  flag(
    'triggers',
    'Triggers',
    false,
    'Their statements are copied as written: what they name is not changed.',
  ),
]

interface CopyPlan {
  /** The database file to attach for the copy, by its name in the rules; null for a copy inside the connection. */
  attach: string | null
  /** The schema the copy is made in. */
  schema: string
  statements: string[]
}

interface Target {
  attach: string | null
  schema: string
  name: string
}

/** Where a copy goes; refused here, before anything is attached, when the person may not change that database. */
async function targetOf(s: SqliteSession, copy: ObjectCopy): Promise<Target> {
  if (copy.target.server !== copy.source.server) refuseChange('A table is copied on its own server')
  const [d, sc, o, ...rest] = copy.target.path
  if (d?.kind !== 'database' || sc?.kind !== 'schema' || o?.kind !== 'table' || rest.length > 0)
    return refuseChange('A table is copied to a table')
  if (d.name === s.database) {
    const schema =
      (await schemasOf(s)).find((n) => same(n, sc.name)) ??
      refuseChange(`There is no schema "${sc.name}"`, 'not-found')
    return { attach: null, schema, name: o.name }
  }
  try {
    // the rules as the person of this session has them: a database they do not name is none
    if (resolveDatabase(s.files, d.name).readOnly)
      refuseChange(
        `The database "${d.name}" is read-only for you: nothing can be copied into it`,
        'permission',
      )
  } catch (e) {
    if (e instanceof FileRuleError) throw errorOfFileRule(e)
    throw e
  }
  if (!same(sc.name, 'main'))
    refuseChange(`A table is copied into the schema "main" of another database, not into "${sc.name}"`)
  return { attach: d.name, schema: ALIAS, name: o.name }
}

const refers = (t: TableState): boolean =>
  t.def.constraints.some((c) => c.type === 'foreign') ||
  t.def.columns.some((c) => c.clauses.some((cl) => cl.kind === 'references'))

/** The table's CREATE statement under the name of the copy: as it is written, or without its references. */
function created(t: TableState, sql: string, target: string, foreignKeys: boolean): string {
  if (foreignKeys || !refers(t))
    return withCreatedName(sql, target) ?? refuseChange(`The definition of "${t.name}" cannot be read`)
  const columns = t.def.columns.map((c) =>
    c.clauses.some((cl) => cl.kind === 'references')
      ? [q(c.name), c.type, ...c.clauses.filter((cl) => cl.kind !== 'references').map((cl) => cl.text)]
          .filter((w) => w !== '')
          .join(' ')
      : c.text,
  )
  const constraints = t.def.constraints.filter((c) => c.type !== 'foreign').map((c) => c.text)
  return writeCreateTable(target, [...columns, ...constraints], {
    withoutRowid: t.def.withoutRowid,
    strict: t.def.strict,
  })
}

/** The statements of a copy. A target in another file is attached when this is called. */
async function plan(s: SqliteSession, copy: ObjectCopy, to: Target): Promise<CopyPlan> {
  const source = await placeOf(s, copy.source)
  if (source.on?.kind !== 'table' || source.part !== null) return refuseChange('Only a table is copied')
  const { attach, schema } = to
  const o = { name: to.name }
  const t = await sqliteReadTable(s, source.schema, source.on.name)
  if (attach === null && same(schema, t.schema) && same(o.name, t.name))
    refuseChange('A table is copied under another name')
  const target = `${q(schema)}.${q(o.name)}`
  const option = (name: string) => {
    const v = copy.options?.[name]
    return v === undefined || v === null
      ? OPTIONS.find((x) => x.name === name)?.default === 'true'
      : v === 'true'
  }
  const plain = t.def.columns
    .filter((c) => !c.clauses.some((cl) => cl.kind === 'generated'))
    .map((c) => c.name)

  if (copy.content === 'data') {
    let columns = plain
    {
      const there = await s.rows(
        'SELECT name FROM pragma_table_xinfo(?1, ?2) WHERE hidden = 0',
        [o.name, schema],
        'ddl',
      )
      if (there.length === 0) refuseChange(`There is no table "${o.name}" in "${schema}"`, 'not-found')
      columns = plain.filter((c) => there.some((x) => same(String(x[0]), c)))
      if (columns.length === 0) refuseChange('The two tables have no column in common')
    }
    const list = columns.map(q).join(', ')
    return {
      attach,
      schema,
      statements: [`INSERT INTO ${target} (${list}) SELECT ${list} FROM ${t.qualified}`],
    }
  }

  const src = q(t.schema)
  const stored = await s.rows(
    `SELECT type, name, sql FROM ${src}.sqlite_schema
      WHERE lower(tbl_name) = lower(?1) AND sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, rowid`,
    [t.name],
    'ddl',
  )
  const out: string[] = []
  if (option('dropTarget')) out.push(`DROP TABLE IF EXISTS ${target}`)
  // the names taken where the copy goes
  const taken = new Set(
    (await s.rows(`SELECT lower(name) FROM ${q(schema)}.sqlite_schema`, [], 'ddl')).map((r) => String(r[0])),
  )
  // the table's own name is taken there only when the copy fails for it, or drops what has it
  taken.delete(o.name.toLowerCase())
  taken.add(o.name.toLowerCase())
  const ownName = (name: string): string => {
    if (!taken.has(name.toLowerCase())) return name
    const stem = name.toLowerCase().includes(t.name.toLowerCase())
      ? name.replace(new RegExp(t.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), () => o.name)
      : `${o.name}_${name}`
    let made = stem
    for (let n = 2; taken.has(made.toLowerCase()); n++) made = `${stem}_${n}`
    return made
  }
  for (const row of stored) {
    const type = String(row[0])
    const sql = String(row[2])
    if (type === 'table') {
      out.push(created(t, sql, target, option('foreignKeys')))
      if (copy.content === 'structure_and_data') {
        const list = [...(t.rowid === null ? [] : [t.rowid]), ...plain.map(q)].join(', ')
        out.push(`INSERT INTO ${target} (${list}) SELECT ${list} FROM ${t.qualified}`)
      }
      continue
    }
    if (!option(type === 'index' ? 'indexes' : 'triggers')) continue
    const name = ownName(String(row[1]))
    taken.add(name.toLowerCase())
    const named = withCreatedName(sql, `${q(schema)}.${q(name)}`)
    out.push(
      (named === null ? null : withOnTable(named, q(o.name))) ??
        refuseChange(`The definition of the ${type} "${String(row[1])}" cannot be read`),
    )
  }
  // records that go into another file with references: checked as a whole, before COMMIT
  const checked =
    attach !== null &&
    copy.content === 'structure_and_data' &&
    option('foreignKeys') &&
    refers(t) &&
    (await s.rows('PRAGMA foreign_keys', [], 'ddl'))[0]?.[0] === 1n
  if (!checked) return { attach, schema, statements: unit(out) }
  return {
    attach,
    schema,
    statements: [
      'PRAGMA foreign_keys = OFF',
      'BEGIN',
      ...out,
      `PRAGMA ${q(schema)}.foreign_key_check`,
      'COMMIT',
      'PRAGMA foreign_keys = ON',
    ],
  }
}

const attachText = (database: string) => `ATTACH ${quoteSqliteString(database)} AS ${q(ALIAS)}`
const detachText = `DETACH ${q(ALIAS)}`

/** A statement as the user's: the connection process resolves what ATTACH names by the rules. */
async function asUser(s: SqliteSession, sql: string): Promise<void> {
  for await (const _ of s.conn.run(sql, [], { user: true })) {
    // nothing to read
  }
}

/** Makes the plan of a copy, and runs `then` with it, while a target in another file is attached. */
async function planned<T>(
  session: Session,
  copy: ObjectCopy,
  then: (s: SqliteSession, p: CopyPlan) => Promise<T>,
): Promise<T> {
  const s = writable(session)
  // the source first: a copy of what is not there needs no other file
  const source = await placeOf(s, copy.source)
  if (source.on?.kind !== 'table' || source.part !== null) return refuseChange('Only a table is copied')
  await sqliteReadTable(s, source.schema, source.on.name)
  const to = await targetOf(s, copy)
  if (to.attach === null) return then(s, await plan(s, copy, to))
  if (s.conn.inTransaction) refuseChange('Another database cannot be attached inside a transaction')
  await asUser(s, attachText(to.attach))
  try {
    return await then(s, await plan(s, copy, to))
  } finally {
    if (!s.conn.closed) await asUser(s, detachText).catch(() => {})
  }
}

const shown = (p: CopyPlan) =>
  sqliteQueries(p.attach === null ? p.statements : [attachText(p.attach), ...p.statements, detachText])

export function copyMembers(): Required<
  Pick<DdlPort, 'copyOptions' | 'copyScript' | 'copy' | 'copiesBetweenDatabases'>
> {
  return {
    copiesBetweenDatabases: true,

    async copyOptions(session: Session, ref) {
      const at = await placeOf(writable(session), ref)
      if (at.on?.kind !== 'table' || at.part !== null) return refuseChange('Only a table is copied')
      return OPTIONS
    },

    copyScript: (session: Session, copy: ObjectCopy) => planned(session, copy, async (_s, p) => shown(p)),

    copy: (session: Session, copy: ObjectCopy) =>
      planned(session, copy, async (s, p) => {
        await runScript(s, p.statements, p.schema)
        return shown(p)
      }),
  }
}
