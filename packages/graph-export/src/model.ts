/**
 * Knowledge graph export (BetterMyAdmin-only, parity exception X66): the relational model the
 * generators read, the classification of MySQL / MariaDB column types, and the conversion of a
 * value as the server sent it (bytes) into a typed value.
 *
 * Everything in this package is pure: the server reads information_schema and the rows
 * (apps/server/src/database/knowledge-graph.ts) and feeds them in.
 */

export interface GColumn {
  name: string
  /** COLUMN_TYPE (`int(10) unsigned`, `enum('a','b')`) */
  type: string
  /** DATA_TYPE, lower case (`int`, `enum`) */
  dataType: string
  nullable: boolean
  comment: string
  /** CHARACTER_MAXIMUM_LENGTH of character and binary types, else null */
  maxLength: number | null
  /** NUMERIC_PRECISION of DECIMAL, else null */
  precision: number | null
}

export interface GTable {
  name: string
  view: boolean
  comment: string
  /** in ORDINAL_POSITION order */
  columns: GColumn[]
  /** the PRIMARY KEY columns, in key order ([] when the table has none) */
  primaryKey: string[]
  /** the other UNIQUE indexes, each in key order */
  uniqueKeys: string[][]
}

export interface GRelation {
  /**
   * `fk`: a FOREIGN KEY constraint; `internal`: a relation of the configuration storage;
   * `inferred`: a suggested relation the user chose for this export (src/infer), which the files
   * mark as inferred
   */
  kind: 'fk' | 'internal' | 'inferred'
  /** the constraint name; `<table>_<column>` for an internal relation */
  name: string
  table: string
  columns: string[]
  refTable: string
  refColumns: string[]
}

/** One database: the tables chosen for the export and the relations between them. */
export interface GSchema {
  db: string
  tables: GTable[]
  relations: GRelation[]
}

/** A value as the server sent it: the bytes of its text form (binary types: the bytes), or NULL. */
export type Cell = Buffer | null

export type ColumnKind =
  | 'int'
  | 'bool'
  | 'decimal'
  | 'float'
  | 'bit'
  | 'date'
  | 'datetime'
  | 'time'
  | 'year'
  | 'string'
  | 'enum'
  | 'set'
  | 'binary'
  | 'json'
  | 'geometry'

export interface TypeOptions {
  /** TINYINT(1) is a boolean (0 = false, anything else = true) */
  tinyintAsBoolean: boolean
  /** how the bytes of binary columns are written */
  binaryAs: 'hex' | 'base64'
}

const KINDS: Record<string, ColumnKind> = {
  tinyint: 'int',
  smallint: 'int',
  mediumint: 'int',
  int: 'int',
  integer: 'int',
  bigint: 'int',
  decimal: 'decimal',
  numeric: 'decimal',
  float: 'float',
  double: 'float',
  real: 'float',
  bit: 'bit',
  date: 'date',
  datetime: 'datetime',
  timestamp: 'datetime',
  time: 'time',
  year: 'year',
  enum: 'enum',
  set: 'set',
  binary: 'binary',
  varbinary: 'binary',
  tinyblob: 'binary',
  blob: 'binary',
  mediumblob: 'binary',
  longblob: 'binary',
  vector: 'binary',
  json: 'json',
  geometry: 'geometry',
  point: 'geometry',
  linestring: 'geometry',
  polygon: 'geometry',
  multipoint: 'geometry',
  multilinestring: 'geometry',
  multipolygon: 'geometry',
  geometrycollection: 'geometry',
  geomcollection: 'geometry',
}

/** The kind of a column: what its values are, whatever their width. */
export function columnKind(col: GColumn, opts: TypeOptions): ColumnKind {
  const kind = KINDS[col.dataType.toLowerCase()] ?? 'string'
  if (kind === 'int' && opts.tinyintAsBoolean && /^tinyint\(1\)(?! unsigned)/i.test(col.type)) return 'bool'
  return kind
}

export const isUnsigned = (col: GColumn): boolean => /\bunsigned\b/i.test(col.type)

/** The values of an ENUM or SET column, parsed from COLUMN_TYPE (`enum('a','it''s')`). */
export function enumValues(col: GColumn): string[] {
  const m = /^(?:enum|set)\((.*)\)$/is.exec(col.type)
  if (m === null) return []
  const out: string[] = []
  const body = m[1] ?? ''
  let i = 0
  while (i < body.length) {
    if (body[i] !== "'") {
      i++
      continue
    }
    let v = ''
    i++
    while (i < body.length) {
      const ch = body[i]
      if (ch === "'") {
        if (body[i + 1] === "'") {
          v += "'"
          i += 2
          continue
        }
        i++
        break
      }
      if (ch === '\\' && i + 1 < body.length) {
        v += body[i + 1]
        i += 2
        continue
      }
      v += ch
      i++
    }
    out.push(v)
  }
  return out
}

/**
 * A junction table: exactly two foreign keys whose columns together are the whole primary key and
 * the whole table. The property-graph formats can write its rows as edges between the two tables.
 */
export function junctionOf(table: GTable, schema: GSchema): [GRelation, GRelation] | null {
  if (table.view || table.primaryKey.length === 0) return null
  const rels = schema.relations.filter((r) => r.table === table.name && r.kind === 'fk')
  if (rels.length !== 2) return null
  const [a, b] = rels as [GRelation, GRelation]
  const cols = [...a.columns, ...b.columns]
  if (new Set(cols).size !== cols.length) return null
  const same = (x: string[], y: string[]) =>
    x.length === y.length && [...x].sort().join('\0') === [...y].sort().join('\0')
  if (!same(cols, table.primaryKey)) return null
  if (
    !same(
      cols,
      table.columns.map((c) => c.name),
    )
  )
    return null
  // a table something else points to keeps its own nodes
  if (schema.relations.some((r) => r.refTable === table.name)) return null
  return [a, b]
}

/** Whether `columns` are the primary key or a unique key of `table` (in any order). */
export function isUniqueTarget(table: GTable, columns: string[]): boolean {
  const want = [...columns].sort().join('\0')
  return [table.primaryKey, ...table.uniqueKeys].some(
    (k) => k.length > 0 && [...k].sort().join('\0') === want,
  )
}

export interface RelationUse {
  rel: GRelation
  /** null when the relation's rows can be written; else why not */
  skipped: string | null
}

/**
 * Which relations can link rows: the referenced columns must identify one row (the primary key or
 * a unique key) of a table that has a primary key, so the row has a name to point at.
 */
export function usableRelations(schema: GSchema): RelationUse[] {
  const byName = new Map(schema.tables.map((t) => [t.name, t]))
  return schema.relations.map((rel) => {
    const child = byName.get(rel.table)
    const parent = byName.get(rel.refTable)
    if (child === undefined || parent === undefined)
      return { rel, skipped: 'a table of the relation is not in the export' }
    if (parent.primaryKey.length === 0)
      return { rel, skipped: `${parent.name} has no primary key, so its rows cannot be referenced` }
    if (!isUniqueTarget(parent, rel.refColumns))
      return { rel, skipped: `${rel.refColumns.join(', ')} is not a unique key of ${parent.name}` }
    return { rel, skipped: null }
  })
}

// ------------------------------------------------------------------ values

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const ISO_DATETIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/
const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?$/

function validDate(s: string): boolean {
  if (!ISO_DATE.test(s)) return false
  const [y, m, d] = s.split('-').map(Number) as [number, number, number]
  if (y === 0 || m < 1 || m > 12 || d < 1) return false
  const days = [
    31,
    (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ]
  return d <= (days[m - 1] ?? 0)
}

const FLOAT = /^-?(\d+(?:\.\d*)?|\.\d+)(e[-+]?\d+)?$/i
/** MySQL writes `1.5e20`; the canonical xsd:double form is `1.5E20` (a mantissa with a point, no `+`). */
function floatText(s: string): string {
  const m = /^(-?)(\d*)\.?(\d*)e([-+]?)(\d+)$/i.exec(s)
  if (m === null) return s
  return `${m[1]}${m[2] === '' ? '0' : m[2]}.${m[3] === '' ? '0' : m[3]}E${m[4] === '-' ? '-' : ''}${m[5]}`
}

/** A value with its type: `text` is the lexical form the formats write. */
export interface TypedValue {
  /** `string` also carries the values that do not fit their column's type (a zero date, TIME '838:59:59') */
  kind:
    | 'int'
    | 'bool'
    | 'decimal'
    | 'float'
    | 'date'
    | 'datetime'
    | 'time'
    | 'year'
    | 'string'
    | 'binary'
    | 'json'
    | 'geometry'
  text: string
}

/** The integer a BIT value's bytes stand for. */
function bitValue(buf: Buffer): string {
  let n = 0n
  for (const b of buf) n = (n << 8n) | BigInt(b)
  return n.toString()
}

/** Canonical JSON text (RFC 8785 order and number form), or null when `text` is not JSON. */
export function canonicalJson(text: string): string | null {
  try {
    return canon(JSON.parse(text))
  } catch {
    return null
  }
}
function canon(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
    .join(',')}}`
}

/** The typed value of a cell (never called with NULL). */
export function typedValue(col: GColumn, cell: Buffer, opts: TypeOptions): TypedValue {
  const kind = columnKind(col, opts)
  switch (kind) {
    case 'binary':
      return {
        kind: 'binary',
        text: opts.binaryAs === 'hex' ? cell.toString('hex').toUpperCase() : cell.toString('base64'),
      }
    case 'bit':
      return { kind: 'int', text: bitValue(cell) }
    default:
  }
  const s = cell.toString('utf8')
  switch (kind) {
    case 'int':
      return /^-?\d+$/.test(s) ? { kind: 'int', text: s } : { kind: 'string', text: s }
    case 'bool':
      return { kind: 'bool', text: s === '0' ? 'false' : 'true' }
    case 'decimal':
      return /^-?\d+(\.\d+)?$/.test(s) ? { kind: 'decimal', text: s } : { kind: 'string', text: s }
    case 'float':
      return FLOAT.test(s) ? { kind: 'float', text: floatText(s) } : { kind: 'string', text: s }
    case 'date':
      return validDate(s) ? { kind: 'date', text: s } : { kind: 'string', text: s }
    case 'datetime': {
      const m = ISO_DATETIME.exec(s)
      return m !== null && validDate(m[1] ?? '') && CLOCK_TIME.test(m[2] ?? '')
        ? { kind: 'datetime', text: `${m[1]}T${m[2]}` }
        : { kind: 'string', text: s }
    }
    case 'time':
      return CLOCK_TIME.test(s) ? { kind: 'time', text: s } : { kind: 'string', text: s }
    case 'year':
      return /^\d{4}$/.test(s) && s !== '0000' ? { kind: 'year', text: s } : { kind: 'string', text: s }
    case 'json': {
      const c = canonicalJson(s)
      return c === null ? { kind: 'string', text: s } : { kind: 'json', text: c }
    }
    case 'geometry':
      return { kind: 'geometry', text: s }
    default:
      return { kind: 'string', text: s }
  }
}

/**
 * The text of a key value in a row's name (IRI or node id): the typed text, so the same row gets
 * the same name wherever it is referenced.
 */
export function keyText(col: GColumn, cell: Cell, opts: TypeOptions): string {
  return cell === null ? '' : typedValue(col, cell, opts).text
}

/**
 * Percent-encoding of the Direct Mapping (https://www.w3.org/TR/rdb-direct-mapping/): everything
 * but the `iunreserved` characters of RFC 3987 becomes %HH of its UTF-8 bytes.
 */
export function pct(s: string): string {
  let out = ''
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0
    const plain =
      (cp >= 0x30 && cp <= 0x39) ||
      (cp >= 0x41 && cp <= 0x5a) ||
      (cp >= 0x61 && cp <= 0x7a) ||
      cp === 0x2d ||
      cp === 0x2e ||
      cp === 0x5f ||
      cp === 0x7e ||
      (cp >= 0xa0 && cp <= 0xd7ff) ||
      (cp >= 0xf900 && cp <= 0xfdcf) ||
      (cp >= 0xfdf0 && cp <= 0xffef) ||
      (cp >= 0x10000 && cp <= 0xeffff && (cp & 0xffff) < 0xfffe)
    if (plain) out += ch
    else for (const b of Buffer.from(ch, 'utf8')) out += `%${b.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return out
}
