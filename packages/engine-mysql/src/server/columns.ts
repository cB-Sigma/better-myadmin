import type { ColumnMeta, Representation } from '@bettermyadmin/engine-api'
import { ref } from '@bettermyadmin/engine-api'

/**
 * A result column as the MySQL protocol describes it (the `Field` of packages/contracts, a port of
 * phpMyAdmin's FieldMetadata), read structurally so this package does not depend on the contracts.
 */
export interface MysqlField {
  name: string
  orgName: string
  orgTable: string
  db: string
  /** MYSQLI_TYPE_* */
  type: number
  flags: { notNull: boolean; unsigned: boolean; binary: boolean; enum: boolean; set: boolean }
  charsetNr: number
}

/** Protocol type number → [type name as SHOW COLUMNS prints its base, representation]. */
const TYPES: Readonly<Record<number, readonly [string, Representation]>> = {
  0: ['decimal', 'decimal'],
  1: ['tinyint', 'integer'],
  2: ['smallint', 'integer'],
  3: ['int', 'integer'],
  4: ['float', 'float'],
  5: ['double', 'float'],
  6: ['null', 'opaque'],
  7: ['timestamp', 'timestamp'],
  8: ['bigint', 'integer'],
  9: ['mediumint', 'integer'],
  10: ['date', 'date'],
  11: ['time', 'time'],
  12: ['datetime', 'timestamp'],
  13: ['year', 'integer'],
  14: ['date', 'date'],
  15: ['varchar', 'text'],
  16: ['bit', 'bytes'],
  245: ['json', 'json'],
  246: ['decimal', 'decimal'],
  247: ['enum', 'enum'],
  248: ['set', 'text'],
  249: ['tinyblob', 'bytes'],
  250: ['mediumblob', 'bytes'],
  251: ['longblob', 'bytes'],
  252: ['blob', 'bytes'],
  253: ['varchar', 'text'],
  254: ['char', 'text'],
  255: ['geometry', 'geometry'],
}
const BLOBS = new Set([249, 250, 251, 252])
const TEXT_OF_BLOB: Readonly<Record<number, string>> = {
  249: 'tinytext',
  250: 'mediumtext',
  251: 'longtext',
  252: 'text',
}
const BINARY_OF_STRING: Readonly<Record<number, string>> = { 253: 'varbinary', 254: 'binary' }

/** The neutral description of a MySQL result column; the protocol field stays in `native`. */
export function columnMeta(f: MysqlField, server: number): ColumnMeta {
  let [nativeType, rep] = TYPES[f.type] ?? ['', 'opaque' as Representation]
  // the protocol sends ENUM and SET as strings with a flag, TEXT as a BLOB with a character set
  if (f.flags.enum) [nativeType, rep] = ['enum', 'enum']
  else if (f.flags.set) [nativeType, rep] = ['set', 'text']
  else if (BLOBS.has(f.type) && !f.flags.binary) [nativeType, rep] = [TEXT_OF_BLOB[f.type] as string, 'text']
  else if (f.flags.binary && BINARY_OF_STRING[f.type] !== undefined)
    [nativeType, rep] = [BINARY_OF_STRING[f.type] as string, 'bytes']
  if (f.flags.unsigned && (rep === 'integer' || rep === 'decimal' || rep === 'float') && f.type !== 13)
    nativeType += ' unsigned'
  return {
    name: f.name,
    nativeType,
    rep,
    nullable: !f.flags.notNull,
    source:
      f.orgTable !== '' && f.orgName !== ''
        ? { container: ref(server, ['database', f.db], ['table', f.orgTable]), field: f.orgName }
        : null,
    native: f,
  }
}
