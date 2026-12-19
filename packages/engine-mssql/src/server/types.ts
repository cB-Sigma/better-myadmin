import type { Representation, TypeGroup, TypeInfo } from '@bettermyadmin/engine-api'
import type { TypeCatalog } from '@bettermyadmin/engine-api/server'
import { aliasBase } from './catalog.ts'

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

/**
 * How a generated statement reads a column as the server's own text: exact numerics, money and the
 * date and time types are converted in T-SQL, in a style that loses nothing, so what arrives does
 * not depend on how the driver decodes a type. Integers, bits, floats, text and bytes arrive as
 * they are (a float is printed by the client: the server's own text of one keeps 6 or 15 digits).
 */
type TextForm = (expr: string) => string

const raw: TextForm = (e) => e
const convert =
  (style?: number): TextForm =>
  (e) =>
    `CONVERT(nvarchar(max), ${e}${style === undefined ? '' : `, ${style}`})`
const method =
  (name: string): TextForm =>
  (e) =>
    `${e}.${name}()`

export interface TypeSpec {
  rep: Representation
  editor: TypeInfo['editor']
  operators: readonly Operator[]
  text: TextForm
  alignRight?: boolean
  /** Equality is defined, so the column can address a record without a key. */
  comparable: boolean
  /** Long values can be cut for the grid. */
  cut?: boolean
  readOnly?: string
}

const NUMBER = [...NULLS, ...EQUAL, ...LISTS, ...ORDER]
const TEXT = [...NULLS, ...EQUAL, ...LISTS, ...ORDER, ...PATTERN]

const SPECS: Readonly<Record<string, TypeSpec>> = {
  bit: { rep: 'boolean', editor: 'checkbox', operators: [...NULLS, ...EQUAL], text: raw, comparable: true },
  tinyint: {
    rep: 'integer',
    editor: 'number',
    operators: NUMBER,
    text: raw,
    alignRight: true,
    comparable: true,
  },
  smallint: {
    rep: 'integer',
    editor: 'number',
    operators: NUMBER,
    text: raw,
    alignRight: true,
    comparable: true,
  },
  int: { rep: 'integer', editor: 'number', operators: NUMBER, text: raw, alignRight: true, comparable: true },
  bigint: {
    rep: 'integer',
    editor: 'number',
    operators: NUMBER,
    text: raw,
    alignRight: true,
    comparable: true,
  },
  decimal: {
    rep: 'decimal',
    editor: 'number',
    operators: NUMBER,
    text: convert(),
    alignRight: true,
    comparable: true,
  },
  numeric: {
    rep: 'decimal',
    editor: 'number',
    operators: NUMBER,
    text: convert(),
    alignRight: true,
    comparable: true,
  },
  money: {
    rep: 'decimal',
    editor: 'number',
    operators: NUMBER,
    text: convert(2),
    alignRight: true,
    comparable: true,
  },
  smallmoney: {
    rep: 'decimal',
    editor: 'number',
    operators: NUMBER,
    text: convert(2),
    alignRight: true,
    comparable: true,
  },
  float: { rep: 'float', editor: 'number', operators: NUMBER, text: raw, alignRight: true, comparable: true },
  real: { rep: 'float', editor: 'number', operators: NUMBER, text: raw, alignRight: true, comparable: true },
  char: { rep: 'text', editor: 'text', operators: TEXT, text: raw, comparable: true },
  varchar: { rep: 'text', editor: 'text', operators: TEXT, text: raw, comparable: true, cut: true },
  nchar: { rep: 'text', editor: 'text', operators: TEXT, text: raw, comparable: true },
  nvarchar: { rep: 'text', editor: 'text', operators: TEXT, text: raw, comparable: true, cut: true },
  text: {
    rep: 'text',
    editor: 'textarea',
    operators: [...NULLS, ...PATTERN],
    text: convert(),
    comparable: false,
    cut: true,
  },
  ntext: {
    rep: 'text',
    editor: 'textarea',
    operators: [...NULLS, ...PATTERN],
    text: convert(),
    comparable: false,
    cut: true,
  },
  xml: { rep: 'text', editor: 'textarea', operators: NULLS, text: convert(), comparable: false, cut: true },
  date: { rep: 'date', editor: 'date', operators: NUMBER, text: convert(23), comparable: true },
  time: { rep: 'time', editor: 'time', operators: NUMBER, text: convert(), comparable: true },
  datetime: { rep: 'timestamp', editor: 'datetime', operators: NUMBER, text: convert(121), comparable: true },
  smalldatetime: {
    rep: 'timestamp',
    editor: 'datetime',
    operators: NUMBER,
    text: convert(120),
    comparable: true,
  },
  datetime2: {
    rep: 'timestamp',
    editor: 'datetime',
    operators: NUMBER,
    text: convert(121),
    comparable: true,
  },
  datetimeoffset: {
    rep: 'timestamp',
    editor: 'datetime',
    operators: NUMBER,
    text: convert(121),
    comparable: true,
  },
  binary: { rep: 'bytes', editor: 'binary', operators: [...NULLS, ...EQUAL], text: raw, comparable: true },
  varbinary: { rep: 'bytes', editor: 'binary', operators: [...NULLS, ...EQUAL], text: raw, comparable: true },
  image: { rep: 'bytes', editor: 'binary', operators: NULLS, text: raw, comparable: false },
  uniqueidentifier: {
    rep: 'text',
    editor: 'text',
    operators: [...NULLS, ...EQUAL, ...LISTS],
    text: raw,
    comparable: true,
  },
  sql_variant: {
    rep: 'opaque',
    editor: 'text',
    operators: [...NULLS, ...EQUAL],
    text: convert(),
    comparable: true,
  },
  hierarchyid: {
    rep: 'opaque',
    editor: 'text',
    operators: [...NULLS, ...EQUAL, ...ORDER],
    text: method('ToString'),
    comparable: true,
  },
  geometry: { rep: 'opaque', editor: 'text', operators: NULLS, text: method('ToString'), comparable: false },
  geography: { rep: 'opaque', editor: 'text', operators: NULLS, text: method('ToString'), comparable: false },
  timestamp: {
    rep: 'bytes',
    editor: 'binary',
    operators: [...NULLS, ...EQUAL],
    text: raw,
    comparable: true,
    readOnly: 'A rowversion is set by the server on every change',
  },
}

const OPAQUE: TypeSpec = {
  rep: 'opaque',
  editor: 'text',
  operators: NULLS,
  text: convert(),
  comparable: false,
}

/** `nvarchar(max)` → `nvarchar`; `dbo.phone` (an alias type) → itself. */
export const baseName = (nativeType: string): string => {
  // up to the first parenthesis, found by hand: /\(.*$/ takes quadratic time on many of them
  const paren = nativeType.indexOf('(')
  return (paren < 0 ? nativeType : nativeType.slice(0, paren)).trim().toLowerCase()
}

/** How a type is read, edited and filtered; an alias type is resolved to its base before this. */
export function specOf(nativeType: string): TypeSpec {
  const base = baseName(nativeType)
  return SPECS[base === 'rowversion' ? 'timestamp' : base] ?? OPAQUE
}

export const VALUE_FUNCTIONS: Readonly<Record<string, readonly string[]>> = {
  datetime: ['GETDATE()', 'SYSDATETIME()'],
  datetime2: ['SYSDATETIME()'],
  datetimeoffset: ['SYSDATETIMEOFFSET()'],
  date: ['CAST(GETDATE() AS date)'],
  uniqueidentifier: ['NEWID()'],
}
export const UNARY_FUNCTIONS = ['UPPER', 'LOWER', 'LTRIM', 'RTRIM']

export function typeInfo(nativeType: string): TypeInfo {
  const spec = specOf(nativeType)
  const base = baseName(nativeType)
  const fns = [
    ...(VALUE_FUNCTIONS[base] ?? []).map((name) => ({ name, takesValue: false })),
    ...(spec.rep === 'text' ? UNARY_FUNCTIONS.map((name) => ({ name, takesValue: true })) : []),
  ]
  return {
    nativeType,
    rep: spec.rep,
    editor: spec.editor,
    operators: spec.operators,
    functions: fns,
    alignRight: spec.alignRight === true,
    ...(spec.readOnly !== undefined ? { readOnly: spec.readOnly } : {}),
  }
}

export const TYPE_GROUPS: readonly TypeGroup[] = [
  {
    label: 'Numeric',
    types: [
      'bit',
      'tinyint',
      'smallint',
      'int',
      'bigint',
      'decimal',
      'numeric',
      'money',
      'smallmoney',
      'float',
      'real',
    ].map((nativeType) => ({ nativeType })),
  },
  {
    label: 'Text',
    types: ['char', 'varchar', 'nchar', 'nvarchar', 'text', 'ntext'].map((nativeType) => ({ nativeType })),
  },
  {
    label: 'Date and time',
    types: ['date', 'time', 'datetime', 'smalldatetime', 'datetime2', 'datetimeoffset'].map((nativeType) => ({
      nativeType,
    })),
  },
  {
    label: 'Binary',
    types: ['binary', 'varbinary', 'image', 'rowversion'].map((nativeType) => ({ nativeType })),
  },
  {
    label: 'Other',
    types: ['uniqueidentifier', 'xml', 'sql_variant', 'hierarchyid', 'geometry', 'geography'].map(
      (nativeType) => ({
        nativeType,
      }),
    ),
  },
]

/** The type catalogue: the system types, and an alias type of a database as the type it is made of. */
export function createMssqlTypeCatalog(): TypeCatalog {
  return {
    async list() {
      return [...TYPE_GROUPS]
    },
    async describe(s, scope, nativeType) {
      // an alias type (dbo.Email) lives in a database: it has what its system type has
      const base = await aliasBase(s, scope, nativeType)
      return base === null ? typeInfo(nativeType) : { ...typeInfo(base), nativeType }
    },
  }
}
