import {
  type Cell,
  type CellMap,
  isBinaryCell,
  isListCell,
  isMapCell,
  isTaggedCell,
} from '@bettermyadmin/engine-api'

/**
 * Canonical Extended JSON (what the bridge sends and takes) to and from cells. Written here, on the
 * GPL side, from the Extended JSON specification: the BSON library is not loaded in this process.
 */

/** A value in canonical Extended JSON. */
export type Ejson = null | boolean | string | number | Ejson[] | { [key: string]: Ejson }

/** The BSON type names of `$type` and of `$jsonSchema`'s `bsonType`, plus `uuid` (binary subtype 4). */
export const BSON_TYPES = [
  'double',
  'string',
  'object',
  'array',
  'binData',
  'objectId',
  'bool',
  'date',
  'null',
  'regex',
  'javascript',
  'int',
  'timestamp',
  'long',
  'decimal',
  'minKey',
  'maxKey',
  'uuid',
] as const
export type BsonType = (typeof BSON_TYPES)[number]

export class ValueError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ValueError'
  }
}

const isObject = (v: unknown): v is Record<string, Ejson> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
const only = (v: Record<string, Ejson>, ...keys: string[]) => {
  const own = Object.keys(v)
  return own.length === keys.length && keys.every((k) => own.includes(k))
}

const pad = (n: number, width = 2) => String(Math.abs(n)).padStart(width, '0')

/** Milliseconds since the epoch as ISO 8601 in UTC; outside the range JavaScript prints, the number itself. */
function dateText(ms: string): string {
  const n = Number(ms)
  if (!Number.isSafeInteger(n) || Math.abs(n) > 8.64e15) return ms
  const d = new Date(n)
  const y = d.getUTCFullYear()
  const year = y >= 0 && y <= 9999 ? pad(y, 4) : `${y < 0 ? '-' : '+'}${pad(y, 6)}`
  return `${year}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}Z`
}

function dateMs(text: string): string {
  if (/^-?\d+$/.test(text)) return text
  const ms = Date.parse(text)
  if (Number.isNaN(ms)) throw new ValueError(`Not a date: ${JSON.stringify(text)}`)
  return String(ms)
}

function uuidText(b64: string): string {
  const hex = Buffer.from(b64, 'base64').toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export interface Typed {
  type: BsonType | 'unknown'
  /** The value's own text; null for null, objects and arrays. */
  text: string | null
}

/** The type of a value and its text. */
export function typeOf(v: Ejson): Typed {
  if (v === null) return { type: 'null', text: null }
  if (typeof v === 'string') return { type: 'string', text: v }
  if (typeof v === 'boolean') return { type: 'bool', text: v ? 'true' : 'false' }
  // canonical Extended JSON has no bare numbers; a relaxed sender's number is a double
  if (typeof v === 'number') return { type: 'double', text: String(v) }
  if (Array.isArray(v)) return { type: 'array', text: null }
  if (only(v, '$numberInt')) return { type: 'int', text: String(v.$numberInt) }
  if (only(v, '$numberLong')) return { type: 'long', text: String(v.$numberLong) }
  if (only(v, '$numberDouble')) return { type: 'double', text: String(v.$numberDouble) }
  if (only(v, '$numberDecimal')) return { type: 'decimal', text: String(v.$numberDecimal) }
  if (only(v, '$oid')) return { type: 'objectId', text: String(v.$oid) }
  if (only(v, '$date')) {
    const d = v.$date
    return { type: 'date', text: isObject(d) ? dateText(String(d.$numberLong)) : String(d) }
  }
  if (only(v, '$binary') && isObject(v.$binary)) {
    const sub = String(v.$binary.subType).padStart(2, '0')
    const b64 = String(v.$binary.base64)
    if (sub === '04' && Buffer.from(b64, 'base64').length === 16) return { type: 'uuid', text: uuidText(b64) }
    if (sub === '00') return { type: 'binData', text: b64 }
    return { type: 'unknown', text: JSON.stringify(v) }
  }
  if (only(v, '$regularExpression') && isObject(v.$regularExpression)) {
    return {
      type: 'regex',
      text: `/${String(v.$regularExpression.pattern)}/${String(v.$regularExpression.options)}`,
    }
  }
  if (only(v, '$timestamp') && isObject(v.$timestamp)) {
    return { type: 'timestamp', text: `${String(v.$timestamp.t)}:${String(v.$timestamp.i)}` }
  }
  if (only(v, '$code')) return { type: 'javascript', text: String(v.$code) }
  if (only(v, '$minKey')) return { type: 'minKey', text: 'MinKey' }
  if (only(v, '$maxKey')) return { type: 'maxKey', text: 'MaxKey' }
  // deprecated types (symbol, undefined, DBPointer, code with scope): carried as their Extended JSON
  if (Object.keys(v).some((k) => k.startsWith('$')) && Object.keys(v).length <= 2) {
    const k = Object.keys(v)[0] as string
    if (['$symbol', '$undefined', '$dbPointer', '$code'].includes(k))
      return { type: 'unknown', text: JSON.stringify(v) }
  }
  return { type: 'object', text: null }
}

/**
 * A value as a cell. A scalar is its text alone when its type is the one the reader expects
 * (`declared`: the field's declared or inferred type; a string when nothing is known); any other
 * scalar is tagged with its type, so a document's values never lose theirs.
 */
export function toCell(v: Ejson, declared?: string): Cell {
  const { type, text } = typeOf(v)
  if (type === 'null') return null
  if (type === 'array') return { list: (v as Ejson[]).map((item) => toCell(item)) }
  if (type === 'object') return { map: toCellMap(v as Record<string, Ejson>) }
  if (type === 'binData') {
    return { b64: text as string, bytes: Buffer.from(text as string, 'base64').length }
  }
  if (type === 'unknown') return { t: 'ejson', v: text as string }
  if (type === (declared ?? 'string')) return text as string
  return { t: type, v: text as string }
}

export function toCellMap(doc: Record<string, Ejson>): CellMap {
  const out: Record<string, Cell> = {}
  for (const [k, v] of Object.entries(doc)) out[k] = toCell(v)
  return out
}

const INT = /^-?(0|[1-9]\d*)$/

function scalar(type: string, text: string): Ejson {
  switch (type) {
    case 'string':
      return text
    case 'int': {
      if (!INT.test(text) || Math.abs(Number(text)) > 2147483648 || text === '2147483648') {
        throw new ValueError(`Not a 32-bit integer: ${JSON.stringify(text)}`)
      }
      return { $numberInt: text }
    }
    case 'long': {
      if (!INT.test(text)) throw new ValueError(`Not an integer: ${JSON.stringify(text)}`)
      const n = BigInt(text)
      if (n > 9223372036854775807n || n < -9223372036854775808n) throw new ValueError('Out of range for long')
      return { $numberLong: text }
    }
    case 'double':
      if (
        !['NaN', 'Infinity', '-Infinity'].includes(text) &&
        (text.trim() === '' || Number.isNaN(Number(text)))
      ) {
        throw new ValueError(`Not a number: ${JSON.stringify(text)}`)
      }
      return { $numberDouble: text }
    case 'decimal':
      if (!/^(-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?|NaN|-?Infinity)$/.test(text)) {
        throw new ValueError(`Not a decimal: ${JSON.stringify(text)}`)
      }
      return { $numberDecimal: text }
    case 'objectId':
      if (!/^[0-9a-fA-F]{24}$/.test(text)) throw new ValueError(`Not an object id: ${JSON.stringify(text)}`)
      return { $oid: text.toLowerCase() }
    case 'bool':
      if (text !== 'true' && text !== 'false')
        throw new ValueError(`Not true or false: ${JSON.stringify(text)}`)
      return text === 'true'
    case 'date':
      return { $date: { $numberLong: dateMs(text) } }
    case 'timestamp': {
      const m = /^(\d+):(\d+)$/.exec(text)
      if (m === null) throw new ValueError(`Not a timestamp (seconds:increment): ${JSON.stringify(text)}`)
      return { $timestamp: { t: Number(m[1]), i: Number(m[2]) } }
    }
    case 'uuid': {
      const hex = text.replace(/-/g, '')
      if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new ValueError(`Not a UUID: ${JSON.stringify(text)}`)
      return { $binary: { base64: Buffer.from(hex, 'hex').toString('base64'), subType: '04' } }
    }
    case 'binData':
      return { $binary: { base64: text, subType: '00' } }
    case 'regex': {
      const m = /^\/(.*)\/([a-z]*)$/s.exec(text)
      if (m === null)
        throw new ValueError(`Not a regular expression (/pattern/options): ${JSON.stringify(text)}`)
      return { $regularExpression: { pattern: m[1] as string, options: m[2] as string } }
    }
    case 'javascript':
      return { $code: text }
    case 'minKey':
      return { $minKey: 1 }
    case 'maxKey':
      return { $maxKey: 1 }
    case 'object':
    case 'array':
    case 'ejson': {
      // a structure entered as text (the JSON editor): relaxed or canonical Extended JSON
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new ValueError(`Not JSON: ${JSON.stringify(text.slice(0, 40))}`)
      }
      return canonical(parsed as Ejson)
    }
    case 'null':
      return null
    default:
      throw new ValueError(`Unknown type "${type}"`)
  }
}

/**
 * Relaxed Extended JSON made canonical, as far as JSON allows: a bare number becomes an int when it
 * is a whole number that fits, a double otherwise.
 */
export function canonical(v: Ejson): Ejson {
  if (typeof v === 'number') {
    if (Number.isInteger(v) && Math.abs(v) < 2147483648) return { $numberInt: String(v) }
    if (Number.isSafeInteger(v)) return { $numberLong: String(v) }
    return { $numberDouble: String(v) }
  }
  if (Array.isArray(v)) return v.map(canonical)
  if (isObject(v)) {
    if (only(v, '$date') && typeof v.$date === 'string') return { $date: { $numberLong: dateMs(v.$date) } }
    const keys = Object.keys(v)
    if (keys.length > 0 && keys.every((k) => k.startsWith('$')) && typeOf(v).type !== 'object') return v
    const out: Record<string, Ejson> = {}
    for (const [k, x] of Object.entries(v)) out[k] = canonical(x)
    return out
  }
  return v
}

/** A cell as a value: a tagged cell is its tag's type, bare text the declared type (a string when none). */
export function fromCell(cell: Cell, declared?: string): Ejson {
  if (cell === null) return null
  if (typeof cell === 'string')
    return scalar(declared === undefined || declared === 'mixed' ? 'string' : declared, cell)
  if (isTaggedCell(cell)) return scalar(cell.t, cell.v)
  if (isBinaryCell(cell)) return { $binary: { base64: cell.b64, subType: '00' } }
  if (isListCell(cell)) return cell.list.map((item) => fromCell(item))
  if (isMapCell(cell)) return fromCellMap(cell.map)
  throw new ValueError('Not a cell')
}

export function fromCellMap(map: CellMap): Record<string, Ejson> {
  const out: Record<string, Ejson> = {}
  for (const [k, v] of Object.entries(map)) out[k] = fromCell(v)
  return out
}

/** A count or another number the server sent, whatever numeric type it chose. */
export function numberOf(v: Ejson | undefined): number {
  if (v === undefined || v === null) return 0
  if (typeof v === 'number') return v
  const t = typeOf(v)
  return t.text === null ? 0 : Number(t.text)
}
