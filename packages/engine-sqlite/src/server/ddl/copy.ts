/**
 * Copies of a table (capability `structure.duplicate`): under another name, into another schema of
 * the connection, or into another database file of the server; with its records, its structure
 * only, or its records only into a table that is there.
 *
 * The structure is the table's own CREATE statement under the new name, so everything written in
 * it is copied: types, defaults, generated columns, keys, checks and references (a reference of
 * the table to itself still names the source). Its indexes are made again, under names of their
 * own where the copy stays in the schema; its triggers only when asked for, with their statements
 * as written. The records keep their rowids.
 *
 * Another database file is reached the one way the engine reaches any file: by its name in the
 * server's rules, as the person of the session has them. The connection process attaches the file
 * the rules resolve that name to (worker.ts), read-only when the rules say so, and the copy is
 * refused before anything runs when the person may not change that database.
 */
import type { PropertySpec } from '@bettermyadmin/engine-api'
import type { DdlPort, ObjectCopy, Session } from '@bettermyadmin/engine-api/server'
import { quoteSqliteName, quoteSqliteString, withCreatedName, withOnTable } from '@bettermyadmin/sqlite-sql'
import { schemasOf } from '../catalog.ts'
import { errorOfFileRule } from '../errors.ts'
import { FileRuleError, resolveDatabase } from '../files.ts'
import type { SqliteSession } from '../session.ts'
import { placeOf, queries, writable } from './place.ts'
import { runScript } from './run.ts'
import { readTable, refuse, unit } from './table.ts'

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
  flag('indexes', 'Indexes', true),
  flag('triggers', 'Triggers', false, 'Their statements are copied as written: what they name is not changed.'),
]

interface CopyPlan {
  /** The database file to attach for the copy, by its name in the rules; null for a copy inside the connection. */
  attach: string | null
  /** The schema the copy is made in. */
  schema: string
  statements: string[]
}

async function plan(s: SqliteSession, copy: ObjectCopy): Promise<CopyPlan> {
  const source = await placeOf(s, copy.source)
  if (source.on?.kind !== 'table' || source.part !== null) return refuse('Only a table is copied')
  if (copy.target.server !== copy.source.server) refuse('A table is copied on its own server')
  const [d, sc, o, ...rest] = copy.target.path
  if (d?.kind !== 'database' || sc?.kind !== 'schema' || o?.kind !== 'table' || rest.length > 0)
    return refuse('A table is copied to a table')
  let attach: string | null = null
  let schema: string
  if (d.name === s.database) {
    schema =
      (await schemasOf(s)).find((n) => same(n, sc.name)) ??
      refuse(`There is no schema "${sc.name}"`, 'not-found')
  } else {
    if (!same(sc.name, 'main'))
      refuse(`A table is copied into the schema "main" of another database, not into "${sc.name}"`)
    try {
      // the rules as the person of this session has them: a database they do not name is none
      if (resolveDatabase(s.files, d.name).readOnly)
        refuse(`The database "${d.name}" is read-only for you: nothing can be copied into it`, 'permission')
    } catch (e) {
      if (e instanceof FileRuleError) throw errorOfFileRule(e)
      throw e
    }
    attach = d.name
    schema = ALIAS
  }
  const t = await readTable(s, source.schema, source.on.name)
  if (attach === null && same(schema, t.schema) && same(o.name, t.name)) refuse('A table is copied under another name')
  const target = `${q(schema)}.${q(o.name)}`
  const option = (name: string) => {
    const v = copy.options?.[name]
    return v === undefined || v === null ? OPTIONS.find((x) => x.name === name)?.default === 'true' : v === 'true'
  }
  const plain = t.def.columns.filter((c) => !c.clauses.some((cl) => cl.kind === 'generated')).map((c) => c.name)

  if (copy.content === 'data') {
    let columns = plain
    if (attach === null) {
      const there = await s.rows(
        'SELECT name FROM pragma_table_xinfo(?1, ?2) WHERE hidden = 0',
        [o.name, schema],
        'ddl',
      )
      if (there.length === 0) refuse(`There is no table "${o.name}" in "${schema}"`, 'not-found')
      columns = plain.filter((c) => there.some((x) => same(String(x[0]), c)))
      if (columns.length === 0) refuse('The two tables have no column in common')
    }
    const list = columns.map(q).join(', ')
    return { attach, schema, statements: [`INSERT INTO ${target} (${list}) SELECT ${list} FROM ${t.qualified}`] }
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
  // the names taken where the copy goes; of a file that is not attached yet, none is known
  const taken = new Set(
    attach !== null
      ? []
      : (await s.rows(`SELECT lower(name) FROM ${q(schema)}.sqlite_schema`, [], 'ddl')).map((r) => String(r[0])),
  )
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
      out.push(withCreatedName(sql, target) ?? refuse(`The definition of "${t.name}" cannot be read`))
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
        refuse(`The definition of the ${type} "${String(row[1])}" cannot be read`),
    )
  }
  return { attach, schema, statements: unit(out) }
}

const attachText = (database: string) => `ATTACH ${quoteSqliteString(database)} AS ${q(ALIAS)}`
const detachText = `DETACH ${q(ALIAS)}`

/** A statement as the user's: the connection process resolves what ATTACH names by the rules. */
async function asUser(s: SqliteSession, sql: string): Promise<void> {
  for await (const _ of s.conn.run(sql, [], { user: true })) {
    // nothing to read
  }
}

export function copyMembers(): Required<
  Pick<DdlPort, 'copyOptions' | 'copyScript' | 'copy' | 'copiesBetweenDatabases'>
> {
  return {
    copiesBetweenDatabases: true,

    async copyOptions(session: Session, ref) {
      const at = await placeOf(writable(session), ref)
      if (at.on?.kind !== 'table' || at.part !== null) return refuse('Only a table is copied')
      return OPTIONS
    },

    async copyScript(session: Session, copy: ObjectCopy) {
      const p = await plan(writable(session), copy)
      return queries(p.attach === null ? p.statements : [attachText(p.attach), ...p.statements, detachText])
    },

    async copy(session: Session, copy: ObjectCopy) {
      const s = writable(session)
      const p = await plan(s, copy)
      if (p.attach === null) {
        await runScript(s, p.statements, p.schema)
        return queries(p.statements)
      }
      if (s.conn.inTransaction) refuse('Another database cannot be attached inside a transaction')
      await asUser(s, attachText(p.attach))
      try {
        await runScript(s, p.statements, p.schema)
      } finally {
        if (!s.conn.closed) await asUser(s, detachText).catch(() => {})
      }
      return queries([attachText(p.attach), ...p.statements, detachText])
    },
  }
}
