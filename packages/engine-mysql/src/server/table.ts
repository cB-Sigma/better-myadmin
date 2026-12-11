import type { ColumnMeta, ObjectRef } from '@bettermyadmin/engine-api'
import type { ServerIdentity, Session } from '@bettermyadmin/engine-api/server'
import { backquote, quoteString } from '@bettermyadmin/sql-gen'
import type { Context } from '@bettermyadmin/sql-lexer'
import { MysqlEngineError } from '../language/engine-error.ts'
import { type MysqlTypeDesc, parseMysqlType } from '../language/types.ts'
import type { Conn } from './connection/connection.ts'
import { connOf } from './connection/session.ts'
import { since } from './version.ts'

/**
 * What the catalogue and the data port read of a table, from `information_schema`. The MySQL page
 * services of the application read the same facts through their own readers (`NavDbi`,
 * `TableReader`, phpMyAdmin's statements, which the parity tests compare); these are the engine's
 * own, shaped for the neutral ports. The two fold into one when the pages move behind the ports.
 */

/** A session as the engine's ports use it. */
export interface My {
  conn: Conn
  /** The index of the configured server: what every reference of a result carries. */
  server: number
  identity: ServerIdentity
  isMariaDb: boolean
  /** A string literal with the session's escaping rules. */
  quote(text: string): string
  /** NO_BACKSLASH_ESCAPES is part of the session's sql_mode. */
  noBackslashEscapes: boolean
  /** The parser context of the session; undefined before post-connect ran. */
  context: Context | undefined
}

export function my(session: Session): My {
  const conn = connOf(session)
  const noBackslashEscapes = /\bNO_BACKSLASH_ESCAPES\b/i.test(session.settings.sqlMode ?? '')
  return {
    conn,
    server: session.server.index,
    identity: session.identity,
    isMariaDb: session.identity.flavor === 'mariadb',
    quote: (text) => quoteString(text, { noBackslashEscapes }),
    noBackslashEscapes,
    context: conn.serverInfo?.context,
  }
}

/** An identifier, quoted; '*' is a name like any other. */
export const ident = (name: string): string => (name === '*' ? '`*`' : backquote(name))

const bad = (message: string) => new MysqlEngineError('other', message)

/** The kinds a database's children have; 'table' and 'view' are the record containers. */
export const CONTAINER_KINDS: ReadonlySet<string> = new Set(['table', 'view'])

export interface TableAddress {
  db: string
  name: string
  /** The kind the reference says; the catalogue says what it is. */
  kind: string
}

/** The database a reference is in; refuses a reference of another server or without one. */
export function databaseOf(m: My, r: ObjectRef): string {
  if (r.server !== m.server) throw bad('The reference belongs to another server')
  const first = r.path[0]
  if (first === undefined || first.kind !== 'database') throw bad('The reference names no database')
  return first.name
}

/** The table or view a reference is, or is inside of. */
export function tableAddress(m: My, r: ObjectRef): TableAddress {
  const db = databaseOf(m, r)
  const second = r.path[1]
  if (second === undefined || !CONTAINER_KINDS.has(second.kind)) {
    throw bad('The reference names no table or view')
  }
  return { db, name: second.name, kind: second.kind }
}

const noSuchTable = (a: Pick<TableAddress, 'db' | 'name'>) =>
  new MysqlEngineError('not-found', `Table '${a.db}.${a.name}' doesn't exist`, {
    code: '1146',
    sqlState: '42S02',
  })

type Row = Record<string, string | null>

export interface TableFacts {
  db: string
  name: string
  /** 'BASE TABLE', 'VIEW', 'SYSTEM VIEW', 'SEQUENCE', 'SYSTEM VERSIONED'. */
  tableType: string
  isView: boolean
  engine: string | null
  rows: string | null
  comment: string
  collation: string | null
  autoIncrement: string | null
  dataLength: string | null
  indexLength: string | null
  rowFormat: string | null
  createOptions: string | null
}

/**
 * `information_schema` compares names without regard to case on some servers, so every reader asks
 * for the name with `=` (which lets the server open one table) and keeps the rows of the exact name.
 */
const exact = (rows: Row[], name: string, column = 't'): Row[] => rows.filter((r) => r[column] === name)

export async function loadTable(m: My, a: Pick<TableAddress, 'db' | 'name'>): Promise<TableFacts> {
  const rows = exact(
    await m.conn.rows(
      `SELECT TABLE_NAME AS t, TABLE_TYPE AS table_type, ENGINE AS engine, TABLE_ROWS AS table_rows,
              TABLE_COMMENT AS table_comment, TABLE_COLLATION AS table_collation,
              AUTO_INCREMENT AS auto_increment, DATA_LENGTH AS data_length, INDEX_LENGTH AS index_length,
              ROW_FORMAT AS row_format, CREATE_OPTIONS AS create_options
         FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ${m.quote(a.db)} AND TABLE_NAME = ${m.quote(a.name)}`,
      'engine.table',
    ),
    a.name,
  )
  const r = rows[0]
  if (r === undefined) throw noSuchTable(a)
  const tableType = r.table_type ?? ''
  const isView = tableType === 'VIEW' || tableType === 'SYSTEM VIEW'
  return {
    db: a.db,
    name: a.name,
    tableType,
    isView,
    engine: r.engine ?? null,
    rows: r.table_rows ?? null,
    // a view's comment is the word VIEW
    comment: isView ? '' : (r.table_comment ?? ''),
    collation: r.table_collation ?? null,
    autoIncrement: r.auto_increment ?? null,
    dataLength: r.data_length ?? null,
    indexLength: r.index_length ?? null,
    rowFormat: r.row_format ?? null,
    createOptions: r.create_options ?? null,
  }
}

export interface TableColumn {
  name: string
  /** COLUMN_TYPE: the type as the server prints it. */
  nativeType: string
  type: MysqlTypeDesc
  nullable: boolean
  /** The default as an expression, null when the column declares none. */
  default: string | null
  autoIncrement: boolean
  /** '' for an ordinary column. */
  generated: '' | 'virtual' | 'stored'
  generation: string | null
  /** `on update CURRENT_TIMESTAMP` and the like, as the server prints EXTRA. */
  extra: string
  comment: string
  collation: string | null
  /** A value of this type can be long: the grid may cut it, and an identity holds its digest. */
  long: 'text' | 'bytes' | 'other' | null
}

const hasExpressionDefaults = since({ mysql: 80013, mariadb: 100201 })

/** A stored default as an expression of the column's type. */
function defaultExpression(m: My, r: Row, type: MysqlTypeDesc): string | null {
  const value = r.dflt ?? null
  if (value === null) return null
  // MariaDB prints the expression itself (a string in quotes, NULL as the word)
  if (m.isMariaDb && hasExpressionDefaults(m.identity)) return value.toUpperCase() === 'NULL' ? null : value
  const extra = (r.extra ?? '').toUpperCase()
  if (extra.includes('DEFAULT_GENERATED') || /^CURRENT_TIMESTAMP(\(\d*\))?$/i.test(value)) return value
  if (type.kind === 'bit' || type.kind === 'int' || type.kind === 'decimal' || type.kind === 'float')
    return value
  return `'${value.replaceAll("'", "''")}'`
}

function longOf(type: MysqlTypeDesc): TableColumn['long'] {
  const length = /^\d+$/.test(type.args) ? Number(type.args) : 0
  switch (type.kind) {
    case 'text':
    case 'json':
      return 'text'
    case 'blob':
      return 'bytes'
    case 'char':
      return length > 255 ? 'text' : null
    case 'binary':
      return length > 255 ? 'bytes' : null
    case 'geometry':
    case 'vector':
    case 'opaque':
      return 'other'
    default:
      return null
  }
}

export async function loadColumns(m: My, a: Pick<TableAddress, 'db' | 'name'>): Promise<TableColumn[]> {
  const rows = exact(
    await m.conn.rows(
      `SELECT TABLE_NAME AS t, COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
              COLUMN_DEFAULT AS dflt, EXTRA AS extra, COLUMN_COMMENT AS comment,
              COLLATION_NAME AS collation, GENERATION_EXPRESSION AS generation
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ${m.quote(a.db)} AND TABLE_NAME = ${m.quote(a.name)}
        ORDER BY ORDINAL_POSITION`,
      'engine.columns',
    ),
    a.name,
  )
  return rows.map((r): TableColumn => {
    const nativeType = r.type ?? ''
    const type = parseMysqlType(nativeType)
    const extra = r.extra ?? ''
    const upper = extra.toUpperCase()
    const generated = upper.includes('VIRTUAL') ? 'virtual' : /STORED|PERSISTENT/.test(upper) ? 'stored' : ''
    return {
      name: r.name ?? '',
      nativeType,
      type,
      nullable: r.nullable === 'YES',
      default: generated === '' ? defaultExpression(m, r, type) : null,
      autoIncrement: upper.includes('AUTO_INCREMENT'),
      generated,
      generation: generated === '' ? null : (r.generation ?? null),
      extra,
      comment: r.comment ?? '',
      collation: r.collation ?? null,
      long: longOf(type),
    }
  })
}

export interface TableIndex {
  name: string
  primary: boolean
  unique: boolean
  /** BTREE, HASH, FULLTEXT, SPATIAL, RTREE. */
  method: string
  comment: string
  visible: boolean
  parts: { column: string | null; expression: string | null; subPart: number | null; nullable: boolean }[]
}

const hasFunctionalIndexes = since({ mysql: 80013, mariadb: null })
const hasIgnoredIndexes = since({ mysql: null, mariadb: 100600 })

/** The indexes of a table: the primary key first, then by name. */
export async function loadIndexes(m: My, a: Pick<TableAddress, 'db' | 'name'>): Promise<TableIndex[]> {
  const more = hasFunctionalIndexes(m.identity)
    ? ', EXPRESSION AS expr, IS_VISIBLE AS visible'
    : hasIgnoredIndexes(m.identity)
      ? ', IGNORED AS ignored'
      : ''
  const rows = exact(
    await m.conn.rows(
      `SELECT TABLE_NAME AS t, INDEX_NAME AS name, NON_UNIQUE AS non_unique, COLUMN_NAME AS col,
              SUB_PART AS sub_part, NULLABLE AS nullable, INDEX_TYPE AS method,
              INDEX_COMMENT AS comment${more}
         FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = ${m.quote(a.db)} AND TABLE_NAME = ${m.quote(a.name)}
        ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
      'engine.indexes',
    ),
    a.name,
  )
  const byName = new Map<string, TableIndex>()
  for (const r of rows) {
    const name = r.name ?? ''
    let index = byName.get(name)
    if (index === undefined) {
      index = {
        name,
        primary: name === 'PRIMARY',
        unique: r.non_unique === '0',
        method: r.method ?? '',
        comment: r.comment ?? '',
        visible: r.visible !== 'NO' && r.ignored !== 'YES',
        parts: [],
      }
      byName.set(name, index)
    }
    index.parts.push({
      column: r.col ?? null,
      expression: r.expr ?? null,
      subPart: r.sub_part == null ? null : Number(r.sub_part),
      nullable: r.nullable === 'YES',
    })
  }
  return [...byName.values()].sort(
    (x, y) => Number(y.primary) - Number(x.primary) || (x.name < y.name ? -1 : x.name > y.name ? 1 : 0),
  )
}

/**
 * The index a record is addressed by: the primary key, or else the unique index with the fewest
 * columns whose columns are all NOT NULL (no expression parts). Null for a table without one.
 */
export function identityIndex(indexes: readonly TableIndex[]): TableIndex | null {
  const usable = indexes.filter(
    (i) => i.unique && i.parts.length > 0 && i.parts.every((p) => p.column !== null && !p.nullable),
  )
  const primary = usable.find((i) => i.primary)
  if (primary !== undefined) return primary
  return [...usable].sort((x, y) => x.parts.length - y.parts.length)[0] ?? null
}

/** The neutral description of a column of a table. */
export function tableColumnMeta(container: ObjectRef, c: TableColumn): ColumnMeta {
  return {
    name: c.name,
    nativeType: c.nativeType,
    rep: c.type.rep,
    nullable: c.nullable,
    source: { container, field: c.name },
    native: { collation: c.collation, extra: c.extra },
  }
}
