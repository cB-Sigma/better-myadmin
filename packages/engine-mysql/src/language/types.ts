import {
  type BinaryCell,
  type Cell,
  type ObjectRef,
  type Representation,
  type TypeGroup,
  type TypeInfo,
  cellBytes,
  isBinaryCell,
} from '@bettermyadmin/engine-api'
import type { Session, TypeCatalog } from '@bettermyadmin/engine-api/server'
import { type ServerInfo, getColumns, parseEnumSetValues } from '@bettermyadmin/mysql-types'
import { MysqlEngineError } from './engine-error.ts'

/**
 * The type catalogue of the MySQL-family engine (docs/architecture/18-multi-engine.md#type-catalogue):
 * what a column type is to the grid, the forms and the filter compiler, read from the type's text as
 * the server prints it (`int(10) unsigned zerofill`, `enum('a','b')`, `decimal(10,2)`).
 *
 * MariaDB's INET4, INET6 and UUID, the VECTOR type of MySQL 9 and MariaDB 11.7 and MariaDB's JSON
 * (an alias of LONGTEXT with a JSON_VALID check) are flavours of the same catalogue: the list a
 * connection is offered comes from its version, the description of a type name does not.
 */

/** What the engine's own code needs to know about a type to read, write and compare its values. */
export type MysqlTypeKind =
  | 'int'
  | 'decimal'
  | 'float'
  | 'bit'
  | 'year'
  | 'char'
  | 'text'
  | 'binary'
  | 'blob'
  | 'enum'
  | 'set'
  | 'date'
  | 'time'
  | 'datetime'
  | 'json'
  | 'geometry'
  | 'uuid'
  | 'inet'
  | 'vector'
  | 'opaque'

export interface MysqlTypeDesc {
  /** As given. */
  nativeType: string
  /** The type name alone, lower case, aliases resolved: 'int', 'varchar', 'multipolygon'. */
  base: string
  /** What stands in the brackets, '' when there are none. */
  args: string
  unsigned: boolean
  zerofill: boolean
  /** The values of an ENUM or SET, unescaped. */
  values: readonly string[]
  kind: MysqlTypeKind
  rep: Representation
}

const ALIASES: Readonly<Record<string, string>> = {
  bool: 'tinyint',
  boolean: 'tinyint',
  integer: 'int',
  int1: 'tinyint',
  int2: 'smallint',
  int3: 'mediumint',
  middleint: 'mediumint',
  int4: 'int',
  int8: 'bigint',
  serial: 'bigint',
  dec: 'decimal',
  numeric: 'decimal',
  fixed: 'decimal',
  number: 'decimal',
  real: 'double',
  'double precision': 'double',
  float4: 'float',
  float8: 'double',
  'character varying': 'varchar',
  'char varying': 'varchar',
  varchar2: 'varchar',
  nvarchar: 'varchar',
  'national varchar': 'varchar',
  character: 'char',
  nchar: 'char',
  'national char': 'char',
  'char byte': 'binary',
  'long varbinary': 'mediumblob',
  'long varchar': 'mediumtext',
  long: 'mediumtext',
  geomcollection: 'geometrycollection',
  xmltype: 'xmltype',
}

const KINDS: Readonly<Record<string, readonly [MysqlTypeKind, Representation]>> = {
  tinyint: ['int', 'integer'],
  smallint: ['int', 'integer'],
  mediumint: ['int', 'integer'],
  int: ['int', 'integer'],
  bigint: ['int', 'integer'],
  decimal: ['decimal', 'decimal'],
  float: ['float', 'float'],
  double: ['float', 'float'],
  // the protocol sends a BIT value as bytes, and so does the grid
  bit: ['bit', 'bytes'],
  year: ['year', 'integer'],
  date: ['date', 'date'],
  time: ['time', 'time'],
  datetime: ['datetime', 'timestamp'],
  timestamp: ['datetime', 'timestamp'],
  char: ['char', 'text'],
  varchar: ['char', 'text'],
  tinytext: ['text', 'text'],
  text: ['text', 'text'],
  mediumtext: ['text', 'text'],
  longtext: ['text', 'text'],
  xmltype: ['text', 'text'],
  binary: ['binary', 'bytes'],
  varbinary: ['binary', 'bytes'],
  tinyblob: ['blob', 'bytes'],
  blob: ['blob', 'bytes'],
  mediumblob: ['blob', 'bytes'],
  longblob: ['blob', 'bytes'],
  enum: ['enum', 'enum'],
  // a SET value is a comma-separated list, as text
  set: ['set', 'text'],
  json: ['json', 'json'],
  geometry: ['geometry', 'geometry'],
  point: ['geometry', 'geometry'],
  linestring: ['geometry', 'geometry'],
  polygon: ['geometry', 'geometry'],
  multipoint: ['geometry', 'geometry'],
  multilinestring: ['geometry', 'geometry'],
  multipolygon: ['geometry', 'geometry'],
  geometrycollection: ['geometry', 'geometry'],
  uuid: ['uuid', 'text'],
  inet4: ['inet', 'text'],
  inet6: ['inet', 'text'],
  vector: ['vector', 'bytes'],
}

/**
 * Reads a column type as the server prints it or as a user names it. Never fails: a name the
 * catalogue does not know is `opaque`.
 */
export function parseMysqlType(nativeType: string): MysqlTypeDesc {
  const text = nativeType.trim()
  const open = text.indexOf('(')
  const close = text.lastIndexOf(')')
  const hasArgs = open > 0 && close > open
  const head = (hasArgs ? text.slice(0, open) : text).trim().toLowerCase().replace(/\s+/g, ' ')
  const tail = (hasArgs ? text.slice(close + 1) : '').toLowerCase()
  // without brackets the attributes follow the name: "int unsigned", "bigint unsigned zerofill"
  const words = head.split(' ')
  let name = head
  let attrs = tail
  if (!hasArgs && ALIASES[head] === undefined && KINDS[head] === undefined) {
    name = words[0] ?? ''
    attrs = words.slice(1).join(' ')
  }
  const base = ALIASES[name] ?? name
  const args = hasArgs ? text.slice(open + 1, close).trim() : ''
  const [kind, rep] = KINDS[base] ?? (['opaque', 'opaque'] as const)
  return {
    nativeType,
    base,
    args: name === 'bool' || name === 'boolean' ? '1' : args,
    unsigned: /\bunsigned\b/.test(attrs) || /\bzerofill\b/.test(attrs) || name === 'serial',
    zerofill: /\bzerofill\b/.test(attrs),
    values: kind === 'enum' || kind === 'set' ? parseEnumSetValues(text, false) : [],
    kind,
    rep,
  }
}

// ── Operators ──────────────────────────────────────────────────────────────────────────────────

type Operator = TypeInfo['operators'][number]
const o = (op: string, label: string, operands: Operator['operands']): Operator => ({ op, label, operands })

const NULLS = [o('isNull', 'IS NULL', 0), o('isNotNull', 'IS NOT NULL', 0)]
const EQUAL = [o('eq', '=', 1), o('ne', '!=', 1)]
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
  o('regex', 'REGEXP', 1),
  o('notRegex', 'NOT REGEXP', 1),
]
const SET_MEMBER = o('hasMember', 'FIND_IN_SET', 1)
const JSON_CONTAINS = o('jsonContains', 'JSON_CONTAINS', 1)

/** Every operator id the filter compiler accepts, with its operand count. */
export const MYSQL_OPERATORS: ReadonlyMap<string, Operator> = new Map(
  [...NULLS, ...EQUAL, ...LISTS, ...ORDER, ...PATTERN, SET_MEMBER, JSON_CONTAINS].map(
    (x) => [x.op, x] as const,
  ),
)

const NUMBER_OPS = [...EQUAL, ...ORDER, ...LISTS, ...NULLS]
const OPS: Readonly<Record<MysqlTypeKind, readonly Operator[]>> = {
  int: NUMBER_OPS,
  decimal: NUMBER_OPS,
  float: NUMBER_OPS,
  year: NUMBER_OPS,
  bit: [...EQUAL, ...NULLS],
  char: [...PATTERN, ...EQUAL, ...ORDER, ...LISTS, ...NULLS],
  text: [...PATTERN, ...EQUAL, ...ORDER, ...LISTS, ...NULLS],
  binary: [...EQUAL, ...NULLS],
  blob: [...EQUAL, ...NULLS],
  enum: [...EQUAL, ...LISTS, ...NULLS],
  set: [SET_MEMBER, ...EQUAL, ...PATTERN.slice(0, 3), ...NULLS],
  date: NUMBER_OPS,
  time: NUMBER_OPS,
  datetime: [...EQUAL, ...ORDER, ...NULLS],
  // a JSON document has no useful equality as text; it is searched
  json: [JSON_CONTAINS, ...PATTERN.slice(0, 3), ...NULLS],
  geometry: [...NULLS],
  uuid: [...EQUAL, ...LISTS, ...PATTERN.slice(0, 5), ...NULLS],
  inet: [...EQUAL, ...LISTS, ...PATTERN.slice(0, 5), ...NULLS],
  vector: [...NULLS],
  opaque: [...EQUAL, ...PATTERN.slice(0, 3), ...LISTS, ...NULLS],
}

/** The operators of a type, in display order. */
export const operatorsOf = (desc: Pick<MysqlTypeDesc, 'kind'>): readonly Operator[] => OPS[desc.kind]

// ── Insert-form functions ──────────────────────────────────────────────────────────────────────

/**
 * Functions the insert and edit forms may apply. A function without an argument stands in place of
 * the value; one with an argument receives the entered value as a literal. The names are the
 * vocabulary of `FieldValue.fn`: nothing else is accepted, so no SQL text arrives from the client.
 */
export const MYSQL_VALUE_FUNCTIONS: Readonly<Record<string, (arg: string) => string>> = {
  'NOW()': () => 'NOW()',
  'CURRENT_TIMESTAMP()': () => 'CURRENT_TIMESTAMP()',
  'UTC_TIMESTAMP()': () => 'UTC_TIMESTAMP()',
  'CURDATE()': () => 'CURDATE()',
  'UTC_DATE()': () => 'UTC_DATE()',
  'CURTIME()': () => 'CURTIME()',
  'UTC_TIME()': () => 'UTC_TIME()',
  'UNIX_TIMESTAMP()': () => 'UNIX_TIMESTAMP()',
  'UUID()': () => 'UUID()',
  'UUID_SHORT()': () => 'UUID_SHORT()',
  'RAND()': () => 'RAND()',
  'CURRENT_USER()': () => 'CURRENT_USER()',
  MD5: (a) => `MD5(${a})`,
  SHA1: (a) => `SHA1(${a})`,
  LOWER: (a) => `LOWER(${a})`,
  UPPER: (a) => `UPPER(${a})`,
  TRIM: (a) => `TRIM(${a})`,
  HEX: (a) => `HEX(${a})`,
  UNHEX: (a) => `UNHEX(${a})`,
  ST_GeomFromText: (a) => `ST_GeomFromText(${a})`,
}
/** The functions that take the entered value as their argument. */
export const MYSQL_UNARY_FUNCTIONS: ReadonlySet<string> = new Set([
  'MD5',
  'SHA1',
  'LOWER',
  'UPPER',
  'TRIM',
  'HEX',
  'UNHEX',
  'ST_GeomFromText',
])

const TEXT_FUNCTIONS = ['MD5', 'SHA1', 'LOWER', 'UPPER', 'TRIM', 'HEX', 'UUID()', 'CURRENT_USER()']
const FUNCTIONS: Partial<Record<MysqlTypeKind, readonly string[]>> = {
  char: TEXT_FUNCTIONS,
  text: TEXT_FUNCTIONS,
  int: ['UNIX_TIMESTAMP()', 'UUID_SHORT()'],
  float: ['RAND()'],
  datetime: ['NOW()', 'CURRENT_TIMESTAMP()', 'UTC_TIMESTAMP()'],
  date: ['CURDATE()', 'UTC_DATE()'],
  time: ['CURTIME()', 'UTC_TIME()'],
  binary: ['UNHEX', 'MD5', 'SHA1'],
  blob: ['UNHEX'],
  uuid: ['UUID()'],
  geometry: ['ST_GeomFromText'],
}

const EDITOR: Readonly<Record<MysqlTypeKind, TypeInfo['editor']>> = {
  int: 'number',
  decimal: 'number',
  float: 'number',
  year: 'number',
  bit: 'binary',
  char: 'text',
  text: 'textarea',
  binary: 'binary',
  blob: 'binary',
  enum: 'select',
  set: 'select',
  date: 'date',
  time: 'time',
  datetime: 'datetime',
  json: 'json',
  geometry: 'geometry',
  uuid: 'text',
  inet: 'text',
  vector: 'text',
  opaque: 'text',
}

/** What the forms and the grid need to know about a type. */
export function mysqlTypeInfo(nativeType: string): TypeInfo {
  const desc = parseMysqlType(nativeType)
  // tinyint(1) is what BOOLEAN makes: a checkbox edits it, the value stays 0 or 1
  const editor = desc.base === 'tinyint' && desc.args === '1' ? 'checkbox' : EDITOR[desc.kind]
  return {
    nativeType,
    rep: desc.rep,
    editor,
    operators: operatorsOf(desc),
    functions: (FUNCTIONS[desc.kind] ?? []).map((name) => ({
      name,
      takesValue: MYSQL_UNARY_FUNCTIONS.has(name),
    })),
    ...(desc.kind === 'enum' || desc.kind === 'set' ? { enumValues: desc.values } : {}),
    alignRight: desc.kind === 'int' || desc.kind === 'decimal' || desc.kind === 'float',
  }
}

// ── Literals ───────────────────────────────────────────────────────────────────────────────────

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const hex = (cell: BinaryCell): string => {
  let out = ''
  for (const byte of cellBytes(cell)) out += byte.toString(16).padStart(2, '0')
  return out
}
/** A binary string literal; an empty one cannot be written as 0x. */
const binaryLiteral = (cell: BinaryCell) => {
  const h = hex(cell)
  return h === '' ? "''" : `0x${h}`
}
/** The text the bytes are in UTF-8; null when they are not. */
function utf8(cell: BinaryCell): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(cellBytes(cell))
  } catch {
    return null
  }
}

const bad = (message: string) => new MysqlEngineError('other', message)

/**
 * A cell as a literal of the column's type, complete as SQL text. `quote` writes a string literal
 * with the session's escaping rules (`NO_BACKSLASH_ESCAPES`).
 *
 * - A number that reads as one is written bare, so it is compared and stored exactly; anything else
 *   is a string the server converts (and refuses in strict mode).
 * - Binary data is a hexadecimal literal: no escaping, no character set.
 * - A BIT value is its number; a geometry given as bytes is the server's own storage form (SRID
 *   and WKB), as text it is WKT.
 */
export function mysqlLiteral(cell: Cell, desc: MysqlTypeDesc, quote: (text: string) => string): string {
  if (cell === null) return 'NULL'
  if (typeof cell !== 'string' && !isBinaryCell(cell)) {
    throw bad('A MySQL column takes text or binary data: lists and documents are written as their text')
  }
  switch (desc.kind) {
    case 'int':
    case 'decimal':
    case 'float':
    case 'year': {
      const text = typeof cell === 'string' ? cell : utf8(cell)
      if (text === null) throw bad('A number is written as text')
      return NUMBER.test(text) ? text : quote(text)
    }
    case 'bit': {
      if (typeof cell === 'string') {
        if (/^[01]+$/.test(cell) && cell.length <= 64) return `b'${cell}'`
        return NUMBER.test(cell) ? cell : quote(cell)
      }
      if (cell.bytes > 8) throw bad('A BIT value has at most 64 bits')
      const h = hex(cell)
      return h === '' ? '0' : BigInt(`0x${h}`).toString(10)
    }
    case 'binary':
    case 'blob':
    case 'vector':
      return typeof cell === 'string' ? quote(cell) : binaryLiteral(cell)
    case 'geometry':
      return typeof cell === 'string' ? `ST_GeomFromText(${quote(cell)})` : binaryLiteral(cell)
    default: {
      if (typeof cell === 'string') return quote(cell)
      // bytes for a text column: text when they are UTF-8, the bytes themselves otherwise
      const text = utf8(cell)
      return text !== null ? quote(text) : binaryLiteral(cell)
    }
  }
}

// ── The catalogue ──────────────────────────────────────────────────────────────────────────────

const NOTES: Readonly<Record<string, string>> = {
  boolean: 'tinyint(1): 0 is false, anything else true',
  serial: 'bigint unsigned NOT NULL AUTO_INCREMENT UNIQUE',
  real: 'double',
}

/** The types the field form offers a connection, from phpMyAdmin's list for its flavour and version. */
export function mysqlTypeGroups(server: ServerInfo): TypeGroup[] {
  const groups: TypeGroup[] = []
  for (const entry of getColumns(server)) {
    if (typeof entry === 'string') continue
    groups.push({
      label: entry.group,
      types: entry.types
        .filter((t) => t !== '-')
        .map((t) => {
          const nativeType = t.toLowerCase()
          const note =
            nativeType === 'json' && server.vendor === 'mariadb'
              ? 'longtext with a JSON_VALID check'
              : NOTES[nativeType]
          return { nativeType, ...(note !== undefined ? { description: note } : {}) }
        }),
    })
  }
  return groups
}

export function createMysqlTypeCatalog(): TypeCatalog {
  return {
    async list(s: Session, _scope: ObjectRef): Promise<TypeGroup[]> {
      const flavor = s.identity.flavor
      return mysqlTypeGroups({
        vendor: flavor === 'mariadb' ? 'mariadb' : flavor === 'percona' ? 'percona' : 'mysql',
        version: s.identity.versionInt,
      })
    },
    // every type of the family can be told from its name: nothing is read from the connection
    describe: async (_s, _scope, nativeType) => mysqlTypeInfo(nativeType),
  }
}
