/**
 * A table as the catalogue has it, and the statements that make one or change one into what a form
 * asks for.
 *
 * SQL Server alters a column only while nothing depends on it. So a change of a column's type or
 * collation first drops what is bound to the column — its default constraint, the keys and indexes
 * it is in, the checks that name it — and makes them again afterwards under their own names; a
 * dropped column takes its default constraint with it. What a foreign key of another table needs
 * (a referenced key) is not dropped: the server refuses, and says which key.
 */
import type { Cell } from '@bettermyadmin/engine-api'
import { lexTsql, unquoteName } from '@bettermyadmin/mssql-sql'
import { declaredType } from '../catalog.ts'
import type { MssqlSession } from '../session.ts'
import {
  type Address,
  type PropertyLevels,
  type Values,
  bit,
  commentStatements,
  mssqlFlag as flag,
  items,
  listOf,
  missing,
  need,
  orNull,
  paren,
  q,
  mssqlQn as qn,
  refuse,
  rename,
  str,
  mssqlText as text,
  transfer,
  whole,
  yes,
} from './common.ts'

export interface ColumnState {
  id: string
  name: string
  type: string
  /** null: the collation of the database, or a type without one. */
  collation: string | null
  notNull: boolean
  default: { name: string; expression: string; systemNamed: boolean } | null
  identity: { seed: string; increment: string } | null
  computed: { expression: string; persisted: boolean } | null
  rowversion: boolean
  comment: string | null
}

export interface IndexState {
  name: string
  /** 'CLUSTERED', 'NONCLUSTERED', 'CLUSTERED COLUMNSTORE', 'XML', 'SPATIAL', … */
  type: string
  unique: boolean
  primary: boolean
  uniqueConstraint: boolean
  filter: string | null
  keys: { column: string; descending: boolean }[]
  included: string[]
  fillFactor: number
  disabled: boolean
  comment: string | null
}

export interface CheckState {
  name: string
  definition: string
  disabled: boolean
  comment: string | null
}

export interface ForeignState {
  name: string
  columns: string[]
  refSchema: string
  refTable: string
  refColumns: string[]
  onDelete: string
  onUpdate: string
  disabled: boolean
  comment: string | null
}

export interface TableState {
  objectId: string
  schema: string
  name: string
  /** 'U' a table, 'V' a view. */
  code: string
  comment: string | null
  columns: ColumnState[]
  indexes: IndexState[]
  checks: CheckState[]
  foreign: ForeignState[]
}

const DESCRIPTION = (major: string, minor: string) =>
  `(SELECT CONVERT(nvarchar(max), ep.value) FROM sys.extended_properties ep
     WHERE ep.class = 1 AND ep.major_id = ${major} AND ep.minor_id = ${minor} AND ep.name = 'MS_Description')`

/** The table or view `schema.name` of the session's database. */
export async function readTable(
  s: MssqlSession,
  schema: string,
  name: string,
  codes: readonly string[] = ['U'],
): Promise<TableState> {
  const head = await s.row(
    `SELECT CONVERT(nvarchar(20), o.object_id), RTRIM(o.type), ${DESCRIPTION('o.object_id', '0')},
            CONVERT(nvarchar(128), DATABASEPROPERTYEX(DB_NAME(), 'Collation'))
       FROM sys.objects o JOIN sys.schemas sc ON sc.schema_id = o.schema_id
      WHERE sc.name = @p0 AND o.name = @p1 AND o.type IN (${codes.map((c) => `'${c}'`).join(', ')})`,
    [schema, name],
    'ddl table',
  )
  if (head === undefined) return missing(`table "${schema}.${name}"`)
  const id = str(head[0])
  const databaseCollation = orNull(head[3])
  const columnRows = await s.rows(
    `SELECT CONVERT(nvarchar(10), c.column_id), c.name, t.name, CONVERT(nvarchar(1), t.is_user_defined), ts.name,
            CONVERT(nvarchar(10), c.max_length), CONVERT(nvarchar(10), c.precision), CONVERT(nvarchar(10), c.scale),
            CONVERT(nvarchar(1), c.is_nullable), CONVERT(nvarchar(1), c.is_identity),
            CONVERT(nvarchar(40), ic.seed_value), CONVERT(nvarchar(40), ic.increment_value),
            cc.definition, CONVERT(nvarchar(1), cc.is_persisted), dc.name, dc.definition,
            CONVERT(nvarchar(1), dc.is_system_named), c.collation_name, ${DESCRIPTION('c.object_id', 'c.column_id')}
       FROM sys.columns c
       JOIN sys.types t ON t.user_type_id = c.user_type_id
       JOIN sys.schemas ts ON ts.schema_id = t.schema_id
       LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
       LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
       LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id
      WHERE c.object_id = @p0
      ORDER BY c.column_id`,
    [id],
    'ddl columns',
  )
  const columns: ColumnState[] = columnRows.map((x) => {
    const system = str(x[2])
    const computed = orNull(x[12])
    const def = orNull(x[15])
    const collation = orNull(x[17])
    return {
      id: str(x[0]),
      name: str(x[1]),
      type: bit(x[3])
        ? qn(str(x[4]), system)
        : system === 'timestamp'
          ? 'rowversion'
          : declaredType(system, Number(x[5]), Number(x[6]), Number(x[7])),
      collation: collation === databaseCollation ? null : collation,
      notNull: !bit(x[8]),
      default: def === null ? null : { name: str(x[14]), expression: def, systemNamed: bit(x[16]) },
      identity: bit(x[9]) ? { seed: str(x[10]) || '1', increment: str(x[11]) || '1' } : null,
      computed: computed === null ? null : { expression: computed, persisted: bit(x[13]) },
      rowversion: system === 'timestamp',
      comment: orNull(x[18]),
    }
  })
  const byId = new Map(columns.map((c) => [c.id, c.name]))

  const indexRows = await s.rows(
    `SELECT CONVERT(nvarchar(10), i.index_id), i.name, i.type_desc, CONVERT(nvarchar(1), i.is_unique),
            CONVERT(nvarchar(1), i.is_primary_key), CONVERT(nvarchar(1), i.is_unique_constraint), i.filter_definition,
            CONVERT(nvarchar(10), ic.column_id), CONVERT(nvarchar(1), ic.is_descending_key),
            CONVERT(nvarchar(1), ic.is_included_column), CONVERT(nvarchar(10), i.fill_factor),
            CONVERT(nvarchar(1), i.is_disabled),
            (SELECT CONVERT(nvarchar(max), ep.value) FROM sys.extended_properties ep
              WHERE ep.class = 7 AND ep.major_id = i.object_id AND ep.minor_id = i.index_id AND ep.name = 'MS_Description')
       FROM sys.indexes i
       LEFT JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
      WHERE i.object_id = @p0 AND i.index_id > 0 AND i.is_hypothetical = 0
      ORDER BY i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id`,
    [id],
    'ddl indexes',
  )
  const indexes = new Map<string, IndexState>()
  for (const x of indexRows) {
    const key = str(x[0])
    let index = indexes.get(key)
    if (index === undefined) {
      index = {
        name: str(x[1]),
        type: str(x[2]).replace(/_/g, ' '),
        unique: bit(x[3]),
        primary: bit(x[4]),
        uniqueConstraint: bit(x[5]),
        filter: orNull(x[6]),
        keys: [],
        included: [],
        fillFactor: Number(x[10] ?? 0),
        disabled: bit(x[11]),
        comment: orNull(x[12]),
      }
      indexes.set(key, index)
    }
    const column = byId.get(str(x[7]))
    if (column === undefined) continue
    if (bit(x[9])) index.included.push(column)
    else index.keys.push({ column, descending: bit(x[8]) })
  }

  const checks = await s.rows(
    `SELECT name, definition, CONVERT(nvarchar(1), is_disabled), ${DESCRIPTION('object_id', '0')}
       FROM sys.check_constraints WHERE parent_object_id = @p0 ORDER BY name`,
    [id],
    'ddl checks',
  )
  const foreignRows = await s.rows(
    `SELECT fk.name, rs.name, rt.name, pc.name, rc.name, fk.delete_referential_action_desc,
            fk.update_referential_action_desc, CONVERT(nvarchar(1), fk.is_disabled), ${DESCRIPTION('fk.object_id', '0')}
       FROM sys.foreign_keys fk
       JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
       JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id
       JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
       JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
       JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
      WHERE fk.parent_object_id = @p0
      ORDER BY fk.name, fkc.constraint_column_id`,
    [id],
    'ddl references',
  )
  const foreign = new Map<string, ForeignState>()
  for (const x of foreignRows) {
    const key = str(x[0])
    let fk = foreign.get(key)
    if (fk === undefined) {
      fk = {
        name: key,
        columns: [],
        refSchema: str(x[1]),
        refTable: str(x[2]),
        refColumns: [],
        onDelete: str(x[5]).replace(/_/g, ' '),
        onUpdate: str(x[6]).replace(/_/g, ' '),
        disabled: bit(x[7]),
        comment: orNull(x[8]),
      }
      foreign.set(key, fk)
    }
    fk.columns.push(str(x[3]))
    fk.refColumns.push(str(x[4]))
  }
  return {
    objectId: id,
    schema,
    name,
    code: str(head[1]),
    comment: orNull(head[2]),
    columns,
    indexes: [...indexes.values()],
    checks: checks.map((x) => ({
      name: str(x[0]),
      definition: str(x[1]),
      disabled: bit(x[2]),
      comment: orNull(x[3]),
    })),
    foreign: [...foreign.values()],
  }
}

// ── the words of keys, indexes and references ──────────────────────────────────────────────────

type Renames = ReadonlyMap<string, string>
const NONE: Renames = new Map()
const renamed = (name: string, renames: Renames) => renames.get(name) ?? name

export const keyColumns = (ix: Pick<IndexState, 'keys'>, renames: Renames = NONE): string =>
  ix.keys.map((k) => `${q(renamed(k.column, renames))}${k.descending ? ' DESC' : ''}`).join(', ')

const ROWSTORE = ['CLUSTERED', 'NONCLUSTERED']

/** What follows `ADD CONSTRAINT name` for a key: `PRIMARY KEY CLUSTERED ([id])`. */
export function keyDefinition(ix: IndexState, renames: Renames = NONE): string {
  return `${ix.primary ? 'PRIMARY KEY' : 'UNIQUE'} ${ix.type} (${keyColumns(ix, renames)})${
    ix.fillFactor > 0 ? ` WITH (FILLFACTOR = ${ix.fillFactor})` : ''
  }`
}

/** `CREATE INDEX` for an index that is no constraint; null for a kind this engine does not write. */
export function indexStatement(
  table: string,
  ix: IndexState,
  opts: { renames?: Renames; dropExisting?: boolean } = {},
): string | null {
  if (!ROWSTORE.includes(ix.type)) return null
  const renames = opts.renames ?? NONE
  let sql = `CREATE ${ix.unique ? 'UNIQUE ' : ''}${ix.type} INDEX ${q(ix.name)} ON ${table} (${keyColumns(ix, renames)})`
  if (ix.included.length > 0) sql += ` INCLUDE (${ix.included.map((c) => q(renamed(c, renames))).join(', ')})`
  if (ix.filter !== null) sql += ` WHERE ${renameInExpression(ix.filter, renames)}`
  const withs = [
    ...(ix.fillFactor > 0 ? [`FILLFACTOR = ${ix.fillFactor}`] : []),
    ...(opts.dropExisting === true ? ['DROP_EXISTING = ON'] : []),
  ]
  if (withs.length > 0) sql += ` WITH (${withs.join(', ')})`
  return sql
}

const ACTIONS = ['NO ACTION', 'CASCADE', 'SET NULL', 'SET DEFAULT']

export function foreignDefinition(fk: ForeignState): string {
  let sql = `FOREIGN KEY (${fk.columns.map(q).join(', ')}) REFERENCES ${qn(fk.refSchema, fk.refTable)} (${fk.refColumns
    .map(q)
    .join(', ')})`
  if (ACTIONS.includes(fk.onDelete) && fk.onDelete !== 'NO ACTION') sql += ` ON DELETE ${fk.onDelete}`
  if (ACTIONS.includes(fk.onUpdate) && fk.onUpdate !== 'NO ACTION') sql += ` ON UPDATE ${fk.onUpdate}`
  return sql
}

/** The stored text of a check or a filter with renamed columns: the server writes column names in brackets. */
export function renameInExpression(expression: string, renames: Renames): string {
  if (renames.size === 0) return expression
  let out = ''
  for (const t of lexTsql(expression)) {
    const to = t.kind === 'bracketed' ? renames.get(unquoteName(t.text)) : undefined
    out += to === undefined ? t.text : q(to)
  }
  return out
}

const mentions = (expression: string, column: string): boolean =>
  lexTsql(expression).some(
    (t) => (t.kind === 'bracketed' || t.kind === 'quoted') && unquoteName(t.text) === column,
  )

// ── form values ────────────────────────────────────────────────────────────────────────────────

export function tableValues(t: TableState): Record<string, Cell> {
  const pk = t.indexes.find((i) => i.primary)
  const inKey = new Set(pk?.keys.map((k) => k.column) ?? [])
  return {
    name: t.name,
    schema: t.schema,
    columns: listOf(
      t.columns.map((c) => ({
        name: c.name,
        was: c.name,
        type: c.computed !== null ? null : c.type,
        notNull: flag(c.notNull),
        primaryKey: flag(inKey.has(c.name)),
        default: c.default?.expression ?? null,
        defaultName: c.default?.name ?? null,
        identity: flag(c.identity !== null),
        seed: c.identity?.seed ?? null,
        increment: c.identity?.increment ?? null,
        computed: c.computed?.expression ?? null,
        persisted: flag(c.computed?.persisted === true),
        collation: c.collation,
        comment: c.comment,
      })),
    ),
    comment: t.comment,
  }
}

interface Wanted {
  name: string
  was: string | null
  type: string | null
  collation: string | null
  notNull: boolean
  default: string | null
  defaultName: string | null
  identity: { seed: string; increment: string } | null
  computed: { expression: string; persisted: boolean } | null
  primaryKey: boolean
  comment: string | null
}

function wantedColumns(v: Values): Wanted[] {
  const out = items(v, 'columns').map((c): Wanted => {
    const name = need(c, 'name', 'The name of a column')
    const computed = text(c, 'computed')
    const type = text(c, 'type')?.trim() ?? null
    if (computed === null && type === null) refuse(`The column "${name}" needs a type`)
    if (computed !== null && (yes(c, 'identity') || text(c, 'default') !== null))
      refuse(`The computed column "${name}" has no default and no identity`)
    return {
      name,
      was: text(c, 'was'),
      type: computed !== null ? null : type,
      collation: computed !== null ? null : (text(c, 'collation')?.trim() ?? null),
      notNull: yes(c, 'notNull') || yes(c, 'primaryKey'),
      default: text(c, 'default')?.trim() ?? null,
      defaultName: text(c, 'defaultName')?.trim() ?? null,
      identity: yes(c, 'identity')
        ? {
            seed: whole(c, 'seed', 'The seed of an identity') ?? '1',
            increment: whole(c, 'increment', 'The increment of an identity') ?? '1',
          }
        : null,
      computed: computed === null ? null : { expression: computed.trim(), persisted: yes(c, 'persisted') },
      primaryKey: yes(c, 'primaryKey'),
      comment: text(c, 'comment'),
    }
  })
  if (out.length === 0) refuse('A table needs at least one column')
  const seen = new Set<string>()
  for (const c of out) {
    const key = c.name.toLowerCase()
    if (seen.has(key)) refuse(`The column "${c.name}" is named twice`)
    seen.add(key)
  }
  return out
}

/** A collation is one word; a type is words, digits, brackets, dots and a length. */
const collationWord = (c: string): string =>
  /^[A-Za-z0-9_]+$/.test(c) ? c : refuse(`"${c}" is no collation`)
const typeWords = (t: string): string =>
  /^[\p{L}\p{N}_ .,()[\]"$#@-]+$/u.test(t) ? t : refuse(`"${t}" is no data type`)

function columnLine(c: Wanted, withDefault = true): string {
  if (c.computed !== null)
    return `${q(c.name)} AS ${paren(c.computed.expression)}${c.computed.persisted ? ' PERSISTED' : ''}${
      c.computed.persisted && c.notNull ? ' NOT NULL' : ''
    }`
  let line = `${q(c.name)} ${typeWords(c.type as string)}`
  if (c.collation !== null) line += ` COLLATE ${collationWord(c.collation)}`
  if (c.identity !== null) line += ` IDENTITY(${c.identity.seed},${c.identity.increment})`
  line += c.notNull ? ' NOT NULL' : ' NULL'
  if (withDefault && c.default !== null)
    line += `${c.defaultName !== null ? ` CONSTRAINT ${q(c.defaultName)}` : ''} DEFAULT ${paren(c.default)}`
  return line
}

const tableLevels = (schema: string, table: string, code = 'U'): PropertyLevels => [
  ['SCHEMA', schema],
  [code === 'V' ? 'VIEW' : 'TABLE', table],
]

function createTable(a: Address, v: Values): string[] {
  const schema = a.schema as string
  const columns = wantedColumns(v)
  const lines = columns.map((c) => columnLine(c))
  const key = columns.filter((c) => c.primaryKey)
  if (key.length > 0)
    lines.push(`CONSTRAINT ${q(`PK_${a.name}`)} PRIMARY KEY (${key.map((c) => q(c.name)).join(', ')})`)
  const out = [`CREATE TABLE ${qn(schema, a.name)} (\n${lines.map((l) => `    ${l}`).join(',\n')}\n)`]
  out.push(...commentStatements(tableLevels(schema, a.name), null, text(v, 'comment')))
  for (const c of columns)
    out.push(...commentStatements([...tableLevels(schema, a.name), ['COLUMN', c.name]], null, c.comment))
  return out
}

const sameWords = (a: string | null, b: string | null): boolean =>
  (a ?? '').replace(/\s+/g, '').toLowerCase() === (b ?? '').replace(/\s+/g, '').toLowerCase()

/** A variable-length type made longer: the one change of a type the server takes with indexes in place. */
function widens(from: string, to: string): boolean {
  const re = /^(varchar|nvarchar|varbinary)\((\d+)\)$/
  const a = re.exec(from.replace(/\s+/g, '').toLowerCase())
  const b = re.exec(to.replace(/\s+/g, '').toLowerCase())
  return a !== null && b !== null && a[1] === b[1] && Number(b[2]) >= Number(a[2])
}

function alterTable(cur: TableState, v: Values): string[] {
  const schema = cur.schema
  const table = qn(schema, cur.name)
  const wanted = wantedColumns(v)
  const current = new Map(cur.columns.map((c) => [c.name, c]))
  const pairs = wanted.map((w) => ({ w, c: w.was === null ? undefined : current.get(w.was) }))
  const kept = new Set(pairs.flatMap((x) => (x.c === undefined ? [] : [x.c.name])))
  if (kept.size !== pairs.filter((x) => x.c !== undefined).length)
    refuse('Two columns of the form are the same column of the table')
  const dropped = cur.columns.filter((c) => !kept.has(c.name))
  const renames = new Map<string, string>()
  for (const { w, c } of pairs) if (c !== undefined && c.name !== w.name) renames.set(c.name, w.name)

  // what each kept column needs
  const heavy = new Set<string>() // by current name: what is bound to the column goes and comes back
  const pkBound = new Set<string>()
  const alters: string[] = []
  const recreate: { c: ColumnState; w: Wanted }[] = []
  const dropDefaults: string[] = []
  const addDefaults: string[] = []
  for (const { w, c } of pairs) {
    if (c === undefined) continue
    if ((c.computed !== null) !== (w.computed !== null))
      refuse(`"${c.name}": a column cannot become a computed column or stop being one; drop it and add one`)
    if ((c.identity !== null) !== (w.identity !== null))
      refuse(`"${c.name}": SQL Server cannot add IDENTITY to a column or take it away; drop it and add one`)
    if (c.identity !== null && w.identity !== null) {
      if (c.identity.seed !== w.identity.seed || c.identity.increment !== w.identity.increment)
        refuse(
          `"${c.name}": the seed and increment of an identity are set when the column is made (DBCC CHECKIDENT reseeds it)`,
        )
    }
    if (c.computed !== null && w.computed !== null) {
      if (
        !sameWords(c.computed.expression, w.computed.expression) &&
        !sameWords(c.computed.expression, paren(w.computed.expression))
      )
        recreate.push({ c, w })
      else if (c.computed.persisted !== w.computed.persisted)
        alters.push(
          `ALTER TABLE ${table} ALTER COLUMN ${q(w.name)} ${w.computed.persisted ? 'ADD' : 'DROP'} PERSISTED`,
        )
      continue
    }
    const typeChanged = !sameWords(c.type, w.type)
    const collationChanged = (c.collation ?? '').toLowerCase() !== (w.collation ?? '').toLowerCase()
    const nullChanged = c.notNull !== w.notNull
    if (c.rowversion && (typeChanged || nullChanged))
      refuse(`"${c.name}": a rowversion column is not altered`)
    let rebound = false
    if (typeChanged || collationChanged) {
      const widened = !collationChanged && widens(c.type, w.type as string)
      if (widened) pkBound.add(c.name)
      else {
        heavy.add(c.name)
        rebound = true
      }
    }
    if (typeChanged || collationChanged || nullChanged) {
      let sql = `ALTER TABLE ${table} ALTER COLUMN ${q(w.name)} ${typeWords(w.type as string)}`
      if (w.collation !== null) sql += ` COLLATE ${collationWord(w.collation)}`
      alters.push(`${sql} ${w.notNull ? 'NOT NULL' : 'NULL'}`)
    }
    const defaultChanged =
      (c.default === null) !== (w.default === null) ||
      (c.default !== null &&
        w.default !== null &&
        !sameWords(c.default.expression, w.default) &&
        !sameWords(c.default.expression, paren(w.default))) ||
      (c.default !== null && w.defaultName !== null && w.defaultName !== c.default.name)
    if (c.default !== null && (defaultChanged || rebound))
      dropDefaults.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(c.default.name)}`)
    if (w.default !== null && (defaultChanged || rebound)) {
      const name = w.defaultName ?? (c.default !== null ? c.default.name : `DF_${cur.name}_${w.name}`)
      addDefaults.push(
        `ALTER TABLE ${table} ADD CONSTRAINT ${q(name)} DEFAULT ${paren(w.default)} FOR ${q(w.name)}`,
      )
    }
  }
  for (const c of dropped)
    if (c.default !== null) dropDefaults.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(c.default.name)}`)

  // a computed column over a column that changes its type or its name goes and comes back; one over
  // a column that leaves has to leave with it, or be given another expression
  const leaving = new Set(dropped.map((c) => c.name))
  /** By current name: an expression that names the column is written again. */
  const bound = new Set([...heavy, ...renames.keys()])
  for (const { w, c } of pairs) {
    if (c === undefined || c.computed === null || w.computed === null || recreate.some((x) => x.c === c))
      continue
    const over = (names: ReadonlySet<string>) =>
      [...names].find((n) => mentions(c.computed?.expression ?? '', n))
    const gone = over(leaving)
    if (gone !== undefined)
      refuse(`The computed column "${c.name}" uses "${gone}": drop it too, or give it another expression`)
    if (over(bound) === undefined) continue
    recreate.push({
      c,
      w: {
        ...w,
        computed: { ...w.computed, expression: renameInExpression(c.computed.expression, renames) },
      },
    })
    heavy.add(c.name)
  }

  // the primary key: as the form's ticks say
  const pk = cur.indexes.find((i) => i.primary)
  const wantKey = wanted.filter((w) => w.primaryKey).map((w) => w.name)
  const curKey = (pk?.keys ?? []).map((k) => renames.get(k.column) ?? k.column)
  const keyChanged = wantKey.length !== curKey.length || wantKey.some((n) => !curKey.includes(n))
  // a filter and a check that name a renamed column hold up its rename: they are written again too
  const usesHeavy = (ix: IndexState, also: ReadonlySet<string> = new Set()) =>
    [...ix.keys.map((k) => k.column), ...ix.included].some((c) => heavy.has(c) || also.has(c)) ||
    (ix.filter !== null && [...bound].some((c) => mentions(ix.filter as string, c)))

  // what is on a column that goes, goes with it: the preview says so
  const usesLeaving = (ix: IndexState) =>
    [...ix.keys.map((k) => k.column), ...ix.included].some((c) => leaving.has(c)) ||
    (ix.filter !== null && [...leaving].some((c) => mentions(ix.filter as string, c)))

  const before: string[] = []
  const after: string[] = []
  // what goes and comes back comes back with its comment
  const again = (type: 'CONSTRAINT' | 'INDEX', name: string, comment: string | null) =>
    after.push(...commentStatements([...tableLevels(schema, cur.name), [type, name]], null, comment))
  for (const f of cur.foreign) {
    const goes = f.columns.some((c) => leaving.has(c))
    if (!goes && !f.columns.some((c) => heavy.has(c))) continue
    before.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(f.name)}`)
    if (goes) continue
    const fk = { ...f, columns: f.columns.map((c) => renames.get(c) ?? c) }
    after.push(
      `ALTER TABLE ${table}${f.disabled ? ' WITH NOCHECK' : ''} ADD CONSTRAINT ${q(f.name)} ${foreignDefinition(fk)}`,
    )
    if (f.disabled) after.push(`ALTER TABLE ${table} NOCHECK CONSTRAINT ${q(f.name)}`)
    again('CONSTRAINT', f.name, f.comment)
  }
  if (pk !== undefined && (keyChanged || usesHeavy(pk, pkBound)))
    before.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(pk.name)}`)
  for (const ix of cur.indexes) {
    if (ix.primary) continue
    if (usesLeaving(ix)) {
      before.push(
        ix.uniqueConstraint
          ? `ALTER TABLE ${table} DROP CONSTRAINT ${q(ix.name)}`
          : `DROP INDEX ${q(ix.name)} ON ${table}`,
      )
      continue
    }
    if (!usesHeavy(ix)) continue
    if (ix.uniqueConstraint) {
      before.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(ix.name)}`)
      after.push(`ALTER TABLE ${table} ADD CONSTRAINT ${q(ix.name)} ${keyDefinition(ix, renames)}`)
      again('CONSTRAINT', ix.name, ix.comment)
      continue
    }
    const made = indexStatement(table, ix, { renames })
    if (made === null)
      refuse(
        `The ${ix.type.toLowerCase()} index "${ix.name}" is on a column whose type changes; drop it first`,
      )
    before.push(`DROP INDEX ${q(ix.name)} ON ${table}`)
    after.push(made as string)
    if (ix.disabled) after.push(`ALTER INDEX ${q(ix.name)} ON ${table} DISABLE`)
    again('INDEX', ix.name, ix.comment)
  }
  for (const k of cur.checks) {
    if ([...leaving].some((c) => mentions(k.definition, c))) {
      before.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(k.name)}`)
      continue
    }
    if (![...bound].some((c) => mentions(k.definition, c))) continue
    before.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(k.name)}`)
    after.push(
      `ALTER TABLE ${table} ADD CONSTRAINT ${q(k.name)} CHECK ${paren(renameInExpression(k.definition, renames))}`,
    )
    if (k.disabled) after.push(`ALTER TABLE ${table} NOCHECK CONSTRAINT ${q(k.name)}`)
    again('CONSTRAINT', k.name, k.comment)
  }
  if (wantKey.length > 0 && (pk === undefined || keyChanged || usesHeavy(pk, pkBound))) {
    const definition =
      pk !== undefined && !keyChanged
        ? keyDefinition(pk, renames)
        : `PRIMARY KEY${pk !== undefined ? ` ${pk.type}` : ''} (${wantKey.map(q).join(', ')})`
    after.push(`ALTER TABLE ${table} ADD CONSTRAINT ${q(pk?.name ?? `PK_${cur.name}`)} ${definition}`)
    if (pk !== undefined) again('CONSTRAINT', pk.name, pk.comment)
  }

  const out: string[] = [...before, ...dropDefaults]
  // a computed column before the columns it is computed from
  const gone = [...recreate.map((x) => x.c), ...dropped]
    .sort((x, y) => Number(y.computed !== null) - Number(x.computed !== null))
    .map((c) => c.name)
  if (gone.length > 0) out.push(`ALTER TABLE ${table} DROP COLUMN ${gone.map(q).join(', ')}`)
  for (const [from, to] of renames) {
    if (recreate.some((x) => x.c.name === from)) continue
    out.push(rename(`${table}.${q(from)}`, to, 'COLUMN'))
  }
  out.push(...alters)
  for (const { w, c } of pairs) {
    if (c !== undefined && !recreate.some((x) => x.c === c)) continue
    out.push(`ALTER TABLE ${table} ADD ${columnLine(w)}`)
  }
  out.push(...addDefaults, ...after)

  // comments: of the table, and of each column under its new name
  const levels = tableLevels(schema, cur.name)
  if (v.comment !== undefined) out.push(...commentStatements(levels, cur.comment, text(v, 'comment')))
  for (const { w, c } of pairs) {
    const had = c === undefined || recreate.some((x) => x.c === c) ? null : c.comment
    out.push(...commentStatements([...levels, ['COLUMN', w.name]], had, w.comment))
  }

  // the table itself, last: every statement above names it as it is
  const name = need(v, 'name', 'The name')
  const toSchema = text(v, 'schema') ?? schema
  if (name !== cur.name) out.push(rename(table, name))
  if (toSchema !== schema) out.push(transfer(toSchema, schema, name))
  return out
}

// Under names of this engine: another engine exports helpers of the same name for its own SQL.
export const mssqlCreateTable = createTable
export const mssqlAlterTable = alterTable
