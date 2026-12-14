/**
 * Changes of a table. SQLite changes a table in place in four ways only: it renames the table,
 * renames a column, adds a column at the end (with restrictions) and drops a column nothing else
 * uses. Those are written as ALTER TABLE. Everything else (a changed type, default or constraint,
 * a new order, STRICT, a foreign key added or removed) is done the way SQLite documents it
 * (https://www.sqlite.org/lang_altertable.html, "Making Other Kinds Of Table Schema Changes"):
 *
 *   PRAGMA foreign_keys = OFF            -- only outside a transaction; restored afterwards
 *   BEGIN
 *   CREATE TABLE new (…)                 -- the table as it is to be
 *   INSERT INTO new (…) SELECT … FROM t  -- the records, with their rowids where both have them
 *   DROP TABLE t
 *   ALTER TABLE new RENAME TO t          -- with legacy_alter_table, so nothing else is rewritten
 *   CREATE INDEX … / CREATE TRIGGER …    -- what went with the old table, from its stored text
 *   PRAGMA foreign_key_check             -- a reference the change broke rolls everything back
 *   COMMIT
 *
 * The order matters: the new table takes the old one's name, never the other way round, so the
 * references other tables, views and triggers hold by name stay right. Views and the triggers of
 * other tables are not touched; run.ts compiles each of them before the transaction and before
 * its end, and one the change broke rolls everything back.
 */
import type { Cell } from '@bettermyadmin/engine-api'
import {
  type TableColumn,
  type TableDefinition,
  lexSqlite,
  quoteSqliteName,
  quoteSqliteString,
  readTableDefinition,
  significant,
  unquoteSqliteName,
  withCreatedSchema,
  writeCreateTable,
} from '@bettermyadmin/sqlite-sql'
import { sqliteTablePlan } from '../catalog.ts'
import { SqliteEngineError } from '../errors.ts'
import type { SqliteSession } from '../session.ts'

export type Values = Readonly<Record<string, Cell>>

export const refuse = (
  message: string,
  kind: 'other' | 'permission' | 'not-found' | 'conflict' = 'other',
): never => {
  throw new SqliteEngineError(kind, message)
}

const q = quoteSqliteName
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

export const textValue = (v: Values, name: string): string | null => {
  const c = v[name]
  return typeof c === 'string' && c.trim() !== '' ? c.trim() : null
}
export const need = (v: Values, name: string, label: string): string =>
  textValue(v, name) ?? refuse(`${label} is required`)
export const yes = (v: Values, name: string): boolean => v[name] === 'true'
export const flagCell = (b: boolean): Cell => (b ? 'true' : 'false')
export const items = (v: Values, name: string): Values[] => {
  const c = v[name]
  if (c === null || c === undefined) return []
  if (typeof c !== 'object' || !('list' in c)) return refuse(`"${name}" is a list`)
  return c.list.map((i) =>
    i !== null && typeof i === 'object' && 'map' in i ? i.map : refuse(`"${name}" is a list of records`),
  )
}
export const listOf = (rows: Record<string, Cell>[]): Cell => ({ list: rows.map((map) => ({ map })) })

/**
 * True when the text is one piece of SQL: its strings and comments end, its parentheses match, and
 * (unless `commas`) no comma or semicolon stands outside them. What a form sends goes into a
 * statement as it is; this keeps a field from ending its clause and starting another.
 */
export function onePiece(sql: string, commas = false): boolean {
  let depth = 0
  for (const t of lexSqlite(sql)) {
    if (t.unterminated === true) return false
    if (t.kind === 'lineComment') return false
    if (t.kind !== 'punctuation') continue
    if (t.text === '(') depth++
    else if (t.text === ')') {
      depth--
      if (depth < 0) return false
    } else if (t.text === ';') return false
    else if (t.text === ',' && depth === 0 && !commas) return false
  }
  return depth === 0
}
export const piece = (sql: string, what: string, commas = false): string =>
  onePiece(sql, commas) ? sql : refuse(`${what} is not one complete piece of SQL: ${sql}`)

// ── A table as it is ────────────────────────────────────────────────────────────────────────────

export interface TableState {
  schema: string
  name: string
  /** `"schema"."name"`. */
  qualified: string
  def: TableDefinition
  /** A name the rowid can be read under, when the table has rowids that are no column of it. */
  rowid: string | null
}

const ROWID_NAMES = ['rowid', '_rowid_', 'oid']

/** A rowid table whose key is the rowid itself: one INTEGER PRIMARY KEY column. */
export function hasRowidAlias(def: TableDefinition): boolean {
  if (def.withoutRowid) return false
  const integer = (c: TableColumn) => /^integer$/i.test(c.type.trim())
  if (def.columns.some((c) => integer(c) && c.clauses.some((cl) => cl.kind === 'primary' && !cl.descending)))
    return true
  const keys = def.constraints.filter((c) => c.type === 'primary')
  const only = keys.length === 1 && keys[0]?.columns.length === 1 ? keys[0].columns[0] : undefined
  return only !== undefined && def.columns.some((c) => same(c.name, only) && integer(c))
}

const autoincrements = (def: TableDefinition): boolean =>
  def.columns.some((c) => c.clauses.some((cl) => cl.kind === 'primary' && cl.autoincrement)) ||
  def.constraints.some((c) => c.autoincrement)

const freeRowid = (def: TableDefinition): string | null =>
  def.withoutRowid ? null : (ROWID_NAMES.find((n) => !def.columns.some((c) => same(c.name, n))) ?? null)

export async function readTable(s: SqliteSession, schema: string, name: string): Promise<TableState> {
  const plan = await sqliteTablePlan(s, {
    server: s.server.index,
    path: [
      { kind: 'database', name: s.database ?? '' },
      { kind: 'schema', name: schema },
      { kind: 'table', name },
    ],
  })
  if (plan.virtual) refuse(`"${plan.name}" is a virtual table: its module decides what it is made of`)
  const def = plan.sql === null ? null : readTableDefinition(plan.sql)
  if (def === null)
    return refuse(
      `The definition of "${plan.name}" cannot be read as columns and constraints: it is changed with statements in the console`,
    )
  return {
    schema: plan.schema,
    name: plan.name,
    qualified: plan.qualified,
    def,
    rowid: hasRowidAlias(def) ? null : freeRowid(def),
  }
}

// ── Columns as the values of a form ─────────────────────────────────────────────────────────────

const COLUMN_FIELDS = [
  'type',
  'notNull',
  'default',
  'primaryKey',
  'autoincrement',
  'unique',
  'collation',
  'generated',
  'check',
] as const

type ColumnForm = Record<(typeof COLUMN_FIELDS)[number], string>

function columnForm(c: TableColumn): ColumnForm {
  const find = <K extends TableColumn['clauses'][number]['kind']>(kind: K) =>
    c.clauses.find((cl): cl is Extract<TableColumn['clauses'][number], { kind: K }> => cl.kind === kind)
  const generated = find('generated')
  const primary = find('primary')
  const collation = find('collate')?.collation ?? ''
  return {
    type: c.type,
    notNull: String(find('notnull') !== undefined),
    default: generated !== undefined ? generated.expression : (find('default')?.value ?? ''),
    primaryKey: String(primary !== undefined),
    autoincrement: String(primary?.autoincrement === true),
    unique: String(find('unique') !== undefined),
    collation: /^(binary|nocase|rtrim)$/i.test(collation) ? collation.toUpperCase() : collation,
    generated: generated === undefined ? '' : generated.stored ? 'stored' : 'virtual',
    check: find('check')?.expression ?? '',
  }
}

/** What a form says about a column, every field as text ('' for none, 'false' for a switch that is off). */
function wantedForm(v: Values): ColumnForm {
  const field = (name: string) => textValue(v, name) ?? ''
  const b = (name: string) => String(yes(v, name))
  return {
    type: field('type'),
    notNull: b('notNull'),
    default: field('default'),
    primaryKey: b('primaryKey'),
    autoincrement: b('autoincrement'),
    unique: b('unique'),
    collation: field('collation'),
    generated: field('generated'),
    check: field('check'),
  }
}

const columnValues = (c: TableColumn): Record<string, Cell> => {
  const f = columnForm(c)
  const orNull = (s: string) => (s === '' ? null : s)
  return {
    name: c.name,
    was: c.name,
    type: orNull(f.type),
    notNull: f.notNull,
    default: orNull(f.default),
    primaryKey: f.primaryKey,
    autoincrement: f.autoincrement,
    unique: f.unique,
    collation: orNull(f.collation),
    generated: f.generated,
    check: orNull(f.check),
  }
}

/** A default as SQLite takes it after DEFAULT: a constant as it is, anything else in parentheses. */
function defaultText(value: string): string {
  const sig = significant(lexSqlite(value))
  const constant = (i: number) =>
    ['number', 'string', 'blob', 'word'].includes(sig[i]?.token.kind ?? '') && sig.length === i + 1
  const signed =
    sig.length === 2 &&
    (sig[0]?.token.text === '+' || sig[0]?.token.text === '-') &&
    sig[1]?.token.kind === 'number'
  if (constant(0) || signed) return value
  if (
    sig[0]?.token.text === '(' &&
    sig[sig.length - 1]?.token.text === ')' &&
    sig[sig.length - 1]?.depth === 0
  ) {
    // one pair around everything, not `(a) + (b)`
    if (!sig.slice(1, -1).some((s) => s.depth === 0)) return value
  }
  return `(${value})`
}

/** A declared type: words, with at most one pair of parentheses around numbers. */
function typeText(type: string): string {
  if (type === '') return ''
  const ok = lexSqlite(type).every(
    (t) =>
      t.kind === 'whitespace' ||
      t.kind === 'word' ||
      t.kind === 'number' ||
      t.kind === 'quoted' ||
      (t.kind === 'punctuation' && ['(', ')', ',', '+', '-'].includes(t.text)),
  )
  return ok && onePiece(type, true) ? type : refuse(`"${type}" is not a type`)
}

const collationText = (name: string) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : q(name))

/**
 * The definition of a column: of a new one from what the form says, of one that exists from its
 * own text with only the clauses rewritten that the form changed. `name` is the name it is
 * written under.
 */
export function composeColumn(wanted: ColumnForm, base: TableColumn | null, name: string): string {
  const cur: ColumnForm =
    base !== null
      ? columnForm(base)
      : {
          type: '',
          notNull: 'false',
          default: '',
          primaryKey: 'false',
          autoincrement: 'false',
          unique: 'false',
          collation: '',
          generated: '',
          check: '',
        }
  const changed = (f: keyof ColumnForm) => cur[f] !== wanted[f]
  if (base !== null && base.name === name && !COLUMN_FIELDS.some(changed)) return base.text
  let clauses = base === null ? [] : base.clauses.map((c) => ({ kind: c.kind as string, text: c.text }))
  const drop = (...kinds: string[]) => {
    clauses = clauses.filter((c) => !kinds.includes(c.kind))
  }
  if (changed('primaryKey') || changed('autoincrement')) {
    drop('primary')
    if (wanted.autoincrement === 'true' && wanted.primaryKey !== 'true')
      refuse(`AUTOINCREMENT goes with a primary key: column "${name}"`)
    if (wanted.primaryKey === 'true')
      clauses.unshift({
        kind: 'primary',
        text: `PRIMARY KEY${wanted.autoincrement === 'true' ? ' AUTOINCREMENT' : ''}`,
      })
  }
  if (changed('notNull')) {
    drop('notnull', 'null')
    if (wanted.notNull === 'true') clauses.push({ kind: 'notnull', text: 'NOT NULL' })
  }
  if (changed('unique')) {
    drop('unique')
    if (wanted.unique === 'true') clauses.push({ kind: 'unique', text: 'UNIQUE' })
  }
  if (changed('check')) {
    const at = clauses.findIndex((c) => c.kind === 'check')
    const made =
      wanted.check === ''
        ? []
        : [{ kind: 'check', text: `CHECK (${piece(wanted.check, 'The check', true)})` }]
    if (at === -1) clauses.push(...made)
    else clauses.splice(at, 1, ...made)
  }
  if (changed('generated') || changed('default')) {
    drop('default', 'generated')
    if (wanted.generated !== '') {
      if (wanted.generated !== 'stored' && wanted.generated !== 'virtual')
        refuse(`"${wanted.generated}" is no kind of generated column`)
      if (wanted.default === '')
        refuse(
          `A generated column needs the expression it is computed from, as its default: column "${name}"`,
        )
      clauses.push({
        kind: 'generated',
        text: `GENERATED ALWAYS AS (${piece(wanted.default, 'The expression', true)}) ${wanted.generated.toUpperCase()}`,
      })
    } else if (wanted.default !== '')
      clauses.push({
        kind: 'default',
        text: `DEFAULT ${defaultText(piece(wanted.default, 'The default', true))}`,
      })
  }
  if (changed('collation')) {
    drop('collate')
    if (wanted.collation !== '')
      clauses.push({ kind: 'collate', text: `COLLATE ${collationText(wanted.collation)}` })
  }
  const type = changed('type') ? typeText(wanted.type) : cur.type
  return [q(name), type, ...clauses.map((c) => c.text)].filter((w) => w !== '').join(' ')
}

/** A column's definition without some of its clauses. */
export const columnWithout = (c: TableColumn, clause: number): string =>
  [q(c.name), c.type, ...c.clauses.filter((_, i) => i !== clause).map((cl) => cl.text)]
    .filter((w) => w !== '')
    .join(' ')

export function tableValues(t: TableState): Record<string, Cell> {
  return {
    name: t.name,
    columns: listOf(t.def.columns.map(columnValues)),
    constraints: null,
    strict: flagCell(t.def.strict),
    withoutRowid: flagCell(t.def.withoutRowid),
  }
}

// ── CREATE TABLE ────────────────────────────────────────────────────────────────────────────────

export function createTableScript(schema: string, v: Values): string[] {
  const name = need(v, 'name', 'The name')
  const columns = items(v, 'columns')
  if (columns.length === 0) refuse('A table needs at least one column')
  const pieces = columns.map((c) =>
    composeColumn(wantedForm(c), null, need(c, 'name', 'The name of a column')),
  )
  for (const line of (textValue(v, 'constraints') ?? '').split('\n')) {
    const constraint = line.trim().replace(/,$/, '')
    if (constraint !== '') pieces.push(piece(constraint, 'A table constraint'))
  }
  return [
    writeCreateTable(`${q(schema)}.${q(name)}`, pieces, {
      withoutRowid: yes(v, 'withoutRowid'),
      strict: yes(v, 'strict'),
    }),
  ]
}

// ── The rebuild ─────────────────────────────────────────────────────────────────────────────────

export interface Rebuild {
  /** The columns and table constraints of the table as it is to be. */
  pieces: string[]
  withoutRowid: boolean
  strict: boolean
  /** The columns that keep their values: the name in the new table (the old name) of each. */
  copy: string[]
  /** Columns that are no more: an index on one of them goes with it. */
  dropped: string[]
  /** Statements on the table once it is written again: columns and the table renamed. */
  afterwards: string[]
}

/** The statements that write a table again as `next` says, with everything that belongs to it. */
export async function rebuildScript(s: SqliteSession, t: TableState, next: Rebuild): Promise<string[]> {
  const sch = q(t.schema)
  const taken = new Set(
    (await s.rows(`SELECT lower(name) FROM ${sch}.sqlite_schema`, [], 'ddl')).map((r) => String(r[0])),
  )
  let temp = `bma_new_${t.name}`
  for (let n = 2; taken.has(temp.toLowerCase()); n++) temp = `bma_new_${t.name}_${n}`
  const options = { withoutRowid: next.withoutRowid, strict: next.strict }
  const made = readTableDefinition(writeCreateTable(q(t.name), next.pieces, options))
  if (made === null) return refuse('The table as it would be cannot be written')
  if (next.copy.length === 0) refuse('No column of the table would be kept: drop the table instead')
  const rowid =
    t.rowid !== null && !hasRowidAlias(made) && freeRowid(made) !== null
      ? (ROWID_NAMES.find(
          (n) => !t.def.columns.some((c) => same(c.name, n)) && !made.columns.some((c) => same(c.name, n)),
        ) ?? null)
      : null
  const columns = [...(rowid === null ? [] : [rowid]), ...next.copy.map(q)].join(', ')
  const out: string[] = []
  const fk = (await s.rows('PRAGMA foreign_keys', [], 'ddl'))[0]?.[0] === 1n
  if (fk) out.push('PRAGMA foreign_keys = OFF')
  out.push(
    'BEGIN',
    'PRAGMA legacy_alter_table = ON',
    writeCreateTable(`${sch}.${q(temp)}`, next.pieces, options),
    `INSERT INTO ${sch}.${q(temp)} (${columns}) SELECT ${columns} FROM ${t.qualified}`,
  )
  if (autoincrements(t.def) && autoincrements(made)) {
    // the highest number ever given stays the highest, also when its record is gone
    const seq = `${sch}.sqlite_sequence`
    const old = `(SELECT seq FROM ${seq} WHERE name = ${quoteSqliteString(t.name)})`
    out.push(
      `UPDATE ${seq} SET seq = max(seq, coalesce(${old}, 0)) WHERE name = ${quoteSqliteString(temp)}`,
      `INSERT INTO ${seq} (name, seq) SELECT ${quoteSqliteString(temp)}, seq FROM ${seq} WHERE name = ${quoteSqliteString(t.name)} AND NOT EXISTS (SELECT 1 FROM ${seq} WHERE name = ${quoteSqliteString(temp)})`,
    )
  }
  out.push(
    `DROP TABLE ${t.qualified}`,
    `ALTER TABLE ${sch}.${q(temp)} RENAME TO ${q(t.name)}`,
    'PRAGMA legacy_alter_table = OFF',
  )
  const belongs = await s.rows(
    `SELECT type, name, sql FROM ${sch}.sqlite_schema
      WHERE lower(tbl_name) = lower(?1) AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY rowid`,
    [t.name],
    'ddl',
  )
  for (const row of belongs) {
    const name = String(row[1])
    // an index on a column that is no more (in its key, an expression or its condition) goes with the column
    if (row[0] === 'index' && next.dropped.some((d) => mentions(String(row[2]), d))) continue
    const again = withCreatedSchema(String(row[2]), sch)
    if (again === null) return refuse(`The definition of the ${String(row[0])} "${name}" cannot be read`)
    out.push(again)
  }
  out.push(...next.afterwards)
  if (fk) out.push(`PRAGMA ${sch}.foreign_key_check`)
  out.push('COMMIT')
  if (fk) out.push('PRAGMA foreign_keys = ON')
  return out
}

/** Several statements as one unit. */
export const unit = (statements: string[]): string[] =>
  statements.length < 2 ? statements : ['BEGIN', ...statements, 'COMMIT']

// ── ALTER TABLE ─────────────────────────────────────────────────────────────────────────────────

/** What SQLite's ADD COLUMN takes: no key, nothing stored, and a constant to fill the records that exist. */
function addsInPlace(w: ColumnForm): boolean {
  if (w.primaryKey === 'true' || w.unique === 'true' || w.generated === 'stored') return false
  if (w.generated !== '') return true
  const constant = w.default !== '' && !w.default.startsWith('(') && defaultText(w.default) === w.default
  if (w.default !== '' && (!constant || /^current_(time|date|timestamp)$/i.test(w.default))) return false
  if (w.notNull === 'true' && (w.default === '' || /^null$/i.test(w.default))) return false
  return true
}

/** A name used anywhere in a piece of a definition (a CHECK, a generated column, a key). */
function mentions(sql: string, name: string): boolean {
  return significant(lexSqlite(sql)).some(
    (x) =>
      ['word', 'quoted', 'bracketed', 'backtick', 'string'].includes(x.token.kind) &&
      same(unquoteSqliteName(x.token.text), name),
  )
}

/** The statements that make the table what the form says. */
export async function alterTableScript(s: SqliteSession, t: TableState, v: Values): Promise<string[]> {
  const name = need(v, 'name', 'The name')
  const strict = yes(v, 'strict')
  const withoutRowid = yes(v, 'withoutRowid')
  const used = new Set<TableColumn>()
  const wanted = items(v, 'columns').map((row) => {
    const was = textValue(row, 'was')
    const base = was === null ? undefined : t.def.columns.find((c) => same(c.name, was) && !used.has(c))
    if (base !== undefined) used.add(base)
    const form = wantedForm(row)
    return {
      name: need(row, 'name', 'The name of a column'),
      base: base ?? null,
      form,
      changed: base !== undefined && COLUMN_FIELDS.some((f) => columnForm(base)[f] !== form[f]),
    }
  })
  if (wanted.length === 0) refuse('A table needs at least one column')
  const names = new Set<string>()
  for (const w of wanted) {
    if (names.has(w.name.toLowerCase())) refuse(`Two columns would be named "${w.name}"`)
    names.add(w.name.toLowerCase())
  }
  const dropped = t.def.columns.filter((c) => !used.has(c))
  const added = wanted.filter((w) => w.base === null)
  const renamed = wanted.filter((w) => w.base !== null && w.base.name !== w.name)
  const places = wanted
    .filter((w) => w.base !== null)
    .map((w) => t.def.columns.indexOf(w.base as TableColumn))
  const moved =
    places.some((at, i) => i > 0 && at < (places[i - 1] as number)) ||
    (wanted.findIndex((w) => w.base === null) !== -1 &&
      wanted.slice(wanted.findIndex((w) => w.base === null)).some((w) => w.base !== null))

  const rename = renamed.map(
    (w) => `ALTER TABLE ${t.qualified} RENAME COLUMN ${q((w.base as TableColumn).name)} TO ${q(w.name)}`,
  )
  const renameTable = name !== t.name ? [`ALTER TABLE ${t.qualified} RENAME TO ${q(name)}`] : []

  const indexes: string[] = []
  if (dropped.length > 0) {
    const rows = await s.rows(
      `SELECT sql FROM ${q(t.schema)}.sqlite_schema WHERE type = 'index' AND lower(tbl_name) = lower(?1) AND sql IS NOT NULL`,
      [t.name],
      'ddl',
    )
    for (const r of rows) indexes.push(String(r[0]))
  }
  /** SQLite drops a column in place when nothing else of the table is built on it. */
  const dropsInPlace = (c: TableColumn): boolean =>
    !indexes.some((sql) => mentions(sql, c.name)) &&
    !c.clauses.some((cl) => cl.kind === 'primary' || cl.kind === 'unique') &&
    !t.def.constraints.some((k) => mentions(k.text, c.name)) &&
    !t.def.columns.some(
      (o) =>
        o !== c &&
        o.clauses.some((cl) => (cl.kind === 'check' || cl.kind === 'generated') && mentions(cl.text, c.name)),
    )

  const rebuild =
    strict !== t.def.strict ||
    withoutRowid !== t.def.withoutRowid ||
    moved ||
    wanted.some((w) => w.changed) ||
    added.some((w) => !addsInPlace(w.form)) ||
    dropped.some((c) => !dropsInPlace(c))

  if (!rebuild) {
    // SQLite drops a column that a trigger of another table still names: as a transaction of its
    // own, the drop is checked like a table written again (run.ts)
    const whole = dropped.length > 0 ? (st: string[]) => ['BEGIN', ...st, 'COMMIT'] : unit
    return whole([
      ...dropped.map((c) => `ALTER TABLE ${t.qualified} DROP COLUMN ${q(c.name)}`),
      ...rename,
      ...added.map((w) => `ALTER TABLE ${t.qualified} ADD COLUMN ${composeColumn(w.form, null, w.name)}`),
      ...renameTable,
    ])
  }
  // the table is written again under the names its columns have now; the new names come after
  for (const w of added) {
    const old = t.def.columns.find((c) => same(c.name, w.name) && used.has(c))
    if (old !== undefined)
      refuse(
        `A new column cannot take the name "${w.name}" in the same change that renames the column that has it: rename first, then add`,
      )
  }
  const gone = (column: string) => dropped.some((d) => same(d.name, column))
  return rebuildScript(s, t, {
    pieces: [
      ...wanted.map((w) => composeColumn(w.form, w.base, w.base === null ? w.name : w.base.name)),
      // a key or a reference on a column that is no more goes with the column
      ...t.def.constraints.filter((k) => !k.columns.some(gone)).map((k) => k.text),
    ],
    withoutRowid,
    strict,
    copy: wanted
      .filter((w) => w.base !== null && w.form.generated === '')
      .map((w) => (w.base as TableColumn).name),
    dropped: dropped.map((c) => c.name),
    afterwards: [...rename, ...renameTable],
  })
}

/** The statements that write the table again with other table constraints, its columns as they are. */
export function rebuildWithPieces(
  s: SqliteSession,
  t: TableState,
  columns: readonly string[],
  constraints: readonly string[],
): Promise<string[]> {
  return rebuildScript(s, t, {
    pieces: [...columns, ...constraints],
    withoutRowid: t.def.withoutRowid,
    strict: t.def.strict,
    copy: t.def.columns.filter((c) => !c.clauses.some((cl) => cl.kind === 'generated')).map((c) => c.name),
    dropped: [],
    afterwards: [],
  })
}
