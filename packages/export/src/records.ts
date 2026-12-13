import { MysqlType, createFieldMetadata } from '@bettermyadmin/mysql-types'
import { Context } from '@bettermyadmin/sql-lexer'
import type { ExportField } from './dbi.ts'

/**
 * What the plugins need to write the records of another engine's statement: a column described
 * by what its values are (`ColumnMeta.rep` of packages/engine-api), turned into the field metadata
 * of the MySQL protocol that the plugins read, and a parser context the plugins hold but do not
 * use for records.
 */
export interface RecordColumn {
  name: string
  /** The column of the source, where the engine knows it. */
  orgName?: string
  /** `integer`, `decimal`, `float`, `boolean`, `date`, `time`, `timestamp`, `bytes`, `json`, `geometry` or another. */
  rep: string
  nullable?: boolean | null
}

const TYPES: Record<string, number> = {
  integer: MysqlType.LONGLONG,
  decimal: MysqlType.NEWDECIMAL,
  float: MysqlType.DOUBLE,
  boolean: MysqlType.TINY,
  date: MysqlType.DATE,
  time: MysqlType.TIME,
  timestamp: MysqlType.DATETIME,
  bytes: MysqlType.BLOB,
  json: MysqlType.JSON,
  geometry: MysqlType.GEOMETRY,
}

const BINARY_CHARSET = 63
const UTF8_CHARSET = 255
const NOT_NULL_FLAG = 1
const BLOB_FLAG = 16

/** The field metadata of a column of another engine's records, in `db`.`table`. */
export function recordField(col: RecordColumn, db: string, table: string): ExportField {
  const type = TYPES[col.rep] ?? MysqlType.VAR_STRING
  const binary = col.rep === 'bytes'
  const meta = createFieldMetadata({
    name: col.name,
    orgName: col.orgName ?? col.name,
    table,
    orgTable: table,
    type,
    flags: (binary ? BLOB_FLAG : 0) | (col.nullable === false ? NOT_NULL_FLAG : 0),
    charsetNr: binary ? BINARY_CHARSET : UTF8_CHARSET,
    length: 0,
  })
  return { ...meta, type, db }
}

export const recordParserContext = (): Context => new Context()
