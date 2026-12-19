import {
  type Cell,
  binaryCell,
  cellBytes,
  isBinaryCell,
  isTaggedCell,
  taggedCell,
} from '@bettermyadmin/engine-api'
import { SqliteEngineError } from './errors.ts'
import type { SqlValue } from './protocol.ts'
import type { StorageClass, TypeSpec } from './types.ts'

/** The storage class of a value as the connection hands it over; null for NULL. */
export function classOf(v: SqlValue): StorageClass | null {
  if (v === null) return null
  if (typeof v === 'bigint') return 'integer'
  if (typeof v === 'number') return 'real'
  if (typeof v === 'string') return 'text'
  return 'blob'
}

/**
 * A floating point number as text that reads back as the same number and cannot be taken for a
 * whole one: the shortest digits that round-trip, with `.0` behind a value without a fraction.
 * SQLite's own text keeps 15 digits and would change the value.
 */
export function sqliteRealText(n: number): string {
  if (n === Number.POSITIVE_INFINITY) return 'Inf'
  if (n === Number.NEGATIVE_INFINITY) return '-Inf'
  const s = Object.is(n, -0) ? '-0' : String(n)
  return /^-?\d+$/.test(s) ? `${s}.0` : s
}

/**
 * A stored value as a cell. A value of a class its column's type expects is plain text; any other
 * is tagged with the class it has, so a number kept as text and text kept in a number column are
 * shown as what they are. Bytes are a binary cell in any column.
 */
export function cellOf(v: SqlValue, natural: readonly StorageClass[]): Cell {
  if (v === null) return null
  if (v instanceof Uint8Array) return binaryCell(v)
  if (typeof v === 'bigint') return natural.includes('integer') ? String(v) : taggedCell('integer', String(v))
  if (typeof v === 'number')
    return natural.includes('real') ? sqliteRealText(v) : taggedCell('real', sqliteRealText(v))
  return natural.includes('text') ? v : taggedCell('text', v)
}

const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

function integerOf(text: string): bigint {
  if (!/^[+-]?\d+$/.test(text.trim()))
    throw new SqliteEngineError('invalid-value', `"${text}" is not a whole number`)
  const n = BigInt(text.trim())
  if (n < INT64_MIN || n > INT64_MAX)
    throw new SqliteEngineError('invalid-value', `${text} does not fit a 64-bit integer`)
  return n
}

function realOf(text: string): number {
  const t = text.trim()
  if (/^[+-]?inf(inity)?$/i.test(t))
    return t.startsWith('-') ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY
  if (!/^[+-]?(\d+(?:\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.test(t))
    throw new SqliteEngineError('invalid-value', `"${text}" is not a number`)
  return Number(t)
}

/**
 * A cell as the value that is bound. Plain text is bound as text and the column makes of it what
 * its affinity says, as it does of a constant in a statement: '12' becomes a whole number in an
 * INTEGER column and stays text in one without a type. A tagged cell is bound as the class it
 * names, bytes as a blob. Nothing SQLite would store is refused.
 */
export function bindOf(cell: Cell, spec?: TypeSpec): SqlValue {
  if (cell === null) return null
  if (typeof cell === 'string') {
    // the two words SQL itself reads as 1 and 0
    if (spec?.rep === 'boolean' && /^(true|false)$/i.test(cell))
      return cell.toLowerCase() === 'true' ? 1n : 0n
    return cell
  }
  if (isBinaryCell(cell)) return cellBytes(cell)
  if (isTaggedCell(cell)) {
    if (cell.t === 'integer') return integerOf(cell.v)
    if (cell.t === 'real') return realOf(cell.v)
    if (cell.t === 'text') return cell.v
    throw new SqliteEngineError('invalid-value', `"${cell.t}" is not a storage class of SQLite`)
  }
  throw new SqliteEngineError('invalid-value', 'A list or a document is not a value of a SQLite column')
}
