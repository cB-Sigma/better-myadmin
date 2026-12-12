import type { Representation, TypeGroup, TypeInfo } from '@bettermyadmin/engine-api'
import type { TypeCatalog } from '@bettermyadmin/engine-api/server'
import { SQLITE_VALUE_TAGS } from '../descriptor/index.ts'

export type Operator = TypeInfo['operators'][number]
const o = (op: string, label: string, operands: Operator['operands']): Operator => ({ op, label, operands })

const NULLS = [o('isNull', 'IS NULL', 0), o('isNotNull', 'IS NOT NULL', 0)]
const EQUAL = [o('eq', '=', 1), o('ne', '<>', 1)]
const LISTS = [o('in', 'IN (…)', 'list'), o('notIn', 'NOT IN (…)', 'list')]
const ORDER = [
  o('lt', '<', 1),
  o('le', '<=', 1),
  o('gt', '>', 1),
  o('ge', '>=', 1),
  o('between', 'BETWEEN', 2),
  o('notBetween', 'NOT BETWEEN', 2),
]
const PATTERN = [
  o('like', 'LIKE', 1),
  o('notLike', 'NOT LIKE', 1),
  o('contains', 'contains', 1),
  o('startsWith', 'starts with', 1),
  o('endsWith', 'ends with', 1),
]
const NUMBER = [...NULLS, ...EQUAL, ...LISTS, ...ORDER]
const TEXT = [...NULLS, ...EQUAL, ...LISTS, ...ORDER, ...PATTERN]

/** The five storage classes without NULL: what a stored value is, whatever its column says. */
export type StorageClass = 'integer' | 'real' | 'text' | 'blob'

/** SQLite's column affinities: what a column tries to make of a value it is given. */
export type Affinity = 'INTEGER' | 'TEXT' | 'BLOB' | 'REAL' | 'NUMERIC'

/**
 * The affinity of a declared type, by SQLite's own five rules in their order
 * (https://www.sqlite.org/datatype3.html#determination_of_column_affinity): a substring decides,
 * so `CHARINT` is INTEGER and `STRING` is NUMERIC.
 */
export function affinityOf(declared: string): Affinity {
  const t = declared.toUpperCase()
  if (t.includes('INT')) return 'INTEGER'
  if (t.includes('CHAR') || t.includes('CLOB') || t.includes('TEXT')) return 'TEXT'
  if (t.includes('BLOB') || t.trim() === '') return 'BLOB'
  if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB')) return 'REAL'
  return 'NUMERIC'
}

export interface TypeSpec {
  rep: Representation
  editor: TypeInfo['editor']
  operators: readonly Operator[]
  alignRight?: boolean
  /**
   * The storage classes a value of the type is expected to have: such a value is a plain cell. A
   * value of another class is stored all the same (SQLite's columns take anything) and is a
   * tagged cell that says what it is. Bytes are always a binary cell.
   */
  natural: readonly StorageClass[]
  /** Long values can be cut for the grid. */
  cut?: boolean
}

const INTEGER: TypeSpec = {
  rep: 'integer',
  editor: 'number',
  operators: NUMBER,
  alignRight: true,
  natural: ['integer'],
}
const FLOAT: TypeSpec = {
  rep: 'float',
  editor: 'number',
  operators: NUMBER,
  alignRight: true,
  natural: ['real'],
}
const DECIMAL: TypeSpec = {
  rep: 'decimal',
  editor: 'number',
  operators: NUMBER,
  alignRight: true,
  natural: ['integer', 'real'],
}
const BOOLEAN: TypeSpec = {
  rep: 'boolean',
  editor: 'checkbox',
  operators: [...NULLS, ...EQUAL],
  natural: ['integer'],
}
const TEXTUAL: TypeSpec = { rep: 'text', editor: 'textarea', operators: TEXT, natural: ['text'], cut: true }
const BYTES: TypeSpec = { rep: 'bytes', editor: 'binary', operators: [...NULLS, ...EQUAL], natural: ['text'] }
// dates and times are a convention of the schema: ISO 8601 text is what SQLite's own functions write
const DATE: TypeSpec = { rep: 'date', editor: 'date', operators: NUMBER, natural: ['text'] }
const TIME: TypeSpec = { rep: 'time', editor: 'time', operators: NUMBER, natural: ['text'] }
const TIMESTAMP: TypeSpec = { rep: 'timestamp', editor: 'datetime', operators: NUMBER, natural: ['text'] }
const JSON_TEXT: TypeSpec = {
  rep: 'json',
  editor: 'json',
  operators: [...NULLS, ...EQUAL, ...PATTERN],
  natural: ['text'],
  cut: true,
}
/** A type name SQLite gives no meaning (and no type at all): any value, edited as text. */
const OPAQUE: TypeSpec = { rep: 'opaque', editor: 'text', operators: TEXT, natural: ['text'], cut: true }

/** `VARCHAR(20)` → `VARCHAR`; `double  precision` → `DOUBLE PRECISION`. */
export const sqliteBaseName = (declared: string): string =>
  declared.replace(/\(.*$/s, '').trim().replace(/\s+/g, ' ').toUpperCase()

const NUMERIC_NAMES: Readonly<Record<string, TypeSpec>> = {
  BOOLEAN: BOOLEAN,
  BOOL: BOOLEAN,
  DATE: DATE,
  TIME: TIME,
  DATETIME: TIMESTAMP,
  TIMESTAMP: TIMESTAMP,
  DECIMAL: DECIMAL,
  DEC: DECIMAL,
  NUMERIC: DECIMAL,
  NUMBER: DECIMAL,
  MONEY: DECIMAL,
  JSON: JSON_TEXT,
  JSONB: JSON_TEXT,
}

/**
 * How a declared type is read, edited and filtered. The affinity decides where it has a meaning
 * (INTEGER, TEXT, REAL, BLOB); under NUMERIC affinity, which is every other name, the well-known
 * names are what they say and anything else is opaque.
 */
export function sqliteSpecOf(declared: string): TypeSpec {
  const base = sqliteBaseName(declared)
  if (base === '') return OPAQUE
  switch (affinityOf(declared)) {
    case 'INTEGER':
      return INTEGER
    case 'TEXT':
      return TEXTUAL
    case 'BLOB':
      return BYTES
    case 'REAL':
      return FLOAT
    default:
      return NUMERIC_NAMES[base] ?? OPAQUE
  }
}

/** What a result column that is no column of a table is shown as, by the values of its first rows. */
export function specOfValues(classes: ReadonlySet<StorageClass>): TypeSpec {
  if (classes.size === 1) {
    if (classes.has('integer')) return INTEGER
    if (classes.has('real')) return FLOAT
    if (classes.has('text')) return TEXTUAL
    return BYTES
  }
  if (classes.size === 2 && classes.has('integer') && classes.has('real')) return DECIMAL
  return OPAQUE
}

export const VALUE_FUNCTIONS: Readonly<Partial<Record<Representation, readonly string[]>>> = {
  date: ["date('now')", "date('now', 'localtime')"],
  time: ["time('now')", "time('now', 'localtime')"],
  timestamp: ["datetime('now')", "datetime('now', 'localtime')", 'CURRENT_TIMESTAMP'],
  integer: ['unixepoch()'],
  bytes: ['randomblob(16)'],
}
export const UNARY_FUNCTIONS = ['upper', 'lower', 'trim']

export function sqliteTypeInfo(nativeType: string): TypeInfo {
  const spec = sqliteSpecOf(nativeType)
  return {
    nativeType,
    rep: spec.rep,
    editor: spec.editor,
    operators: spec.operators,
    functions: [
      ...(VALUE_FUNCTIONS[spec.rep] ?? []).map((name) => ({ name, takesValue: false })),
      ...(spec.rep === 'text' ? UNARY_FUNCTIONS.map((name) => ({ name, takesValue: true })) : []),
    ],
    alignRight: spec.alignRight === true,
    valueTags: SQLITE_VALUE_TAGS,
  }
}

/**
 * SQLite has no list of types: a column's type is any name. These are the names the field form
 * offers: the five a STRICT table knows, and the conventional names of what SQLite stores as
 * numbers or text.
 */
export const TYPE_GROUPS: readonly TypeGroup[] = [
  {
    label: 'Numeric',
    types: [
      { nativeType: 'INTEGER', description: 'A whole number of up to 8 bytes' },
      { nativeType: 'REAL', description: 'An 8-byte floating point number' },
      {
        nativeType: 'NUMERIC',
        description: 'A whole number when the value is one, a floating point number otherwise',
      },
      { nativeType: 'BOOLEAN', description: 'Stored as the whole numbers 0 and 1' },
    ],
  },
  { label: 'Text', types: [{ nativeType: 'TEXT' }, { nativeType: 'JSON', description: 'JSON as text' }] },
  {
    label: 'Date and time',
    types: [
      { nativeType: 'DATE', description: 'Text as YYYY-MM-DD' },
      { nativeType: 'TIME', description: 'Text as HH:MM:SS' },
      { nativeType: 'DATETIME', description: 'Text as YYYY-MM-DD HH:MM:SS' },
    ],
  },
  { label: 'Binary', types: [{ nativeType: 'BLOB' }] },
  { label: 'Other', types: [{ nativeType: 'ANY', description: 'Any value, kept as it is given' }] },
]

/** The type catalogue: a type is a name, and the name alone says how it is treated. */
export function createSqliteTypeCatalog(): TypeCatalog {
  return {
    async list() {
      return TYPE_GROUPS.map((g) => ({ label: g.label, types: g.types.map((t) => ({ ...t })) }))
    },
    async describe(_s, _scope, nativeType) {
      return sqliteTypeInfo(nativeType)
    },
  }
}
