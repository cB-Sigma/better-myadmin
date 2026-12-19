/**
 * Values as they cross an engine port and the wire (docs/architecture/18-multi-engine.md#queries-and-results).
 *
 * Never a JavaScript number, boolean or Date: a scalar is the server's own text for the value.
 * The first three variants are the `Cell` of packages/contracts, so tabular SQL results keep their
 * shape; the others carry what a document engine returns.
 */
export type Cell = null | string | BinaryCell | ListCell | MapCell | TaggedCell

/** Binary data, base64, with its length in bytes. */
export interface BinaryCell {
  readonly b64: string
  readonly bytes: number
}
/** An array, when the engine returns it structured. */
export interface ListCell {
  readonly list: readonly Cell[]
}
/** A document or record. */
export interface MapCell {
  readonly map: CellMap
}
/** A scalar its text alone would not identify (an object id, a 128-bit decimal). */
export interface TaggedCell {
  readonly t: string
  readonly v: string
}
export type CellMap = { readonly [field: string]: Cell }

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
const onlyKeys = (v: Record<string, unknown>, ...keys: string[]) => {
  const own = Object.keys(v)
  return own.length === keys.length && keys.every((k) => own.includes(k))
}

export const isBinaryCell = (c: unknown): c is BinaryCell =>
  isObject(c) && onlyKeys(c, 'b64', 'bytes') && typeof c.b64 === 'string' && typeof c.bytes === 'number'
export const isListCell = (c: unknown): c is ListCell =>
  isObject(c) && onlyKeys(c, 'list') && Array.isArray(c.list)
export const isMapCell = (c: unknown): c is MapCell => isObject(c) && onlyKeys(c, 'map') && isObject(c.map)
export const isTaggedCell = (c: unknown): c is TaggedCell =>
  isObject(c) && onlyKeys(c, 't', 'v') && typeof c.t === 'string' && typeof c.v === 'string'

/** A cell that is one value (null, text, binary or tagged), not a list or a map. */
export const isScalarCell = (c: Cell): c is null | string | BinaryCell | TaggedCell =>
  c === null || typeof c === 'string' || isBinaryCell(c) || isTaggedCell(c)

/** Deep check that a value is a well-formed cell: what an engine in another process must send. */
export function isCell(value: unknown): value is Cell {
  if (value === null || typeof value === 'string') return true
  if (isBinaryCell(value))
    return Number.isInteger(value.bytes) && value.bytes >= 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value.b64)
  if (isTaggedCell(value)) return value.t !== ''
  if (isListCell(value)) return value.list.every(isCell)
  if (isMapCell(value)) return isCellMap(value.map)
  return false
}

export function isCellMap(value: unknown): value is CellMap {
  return isObject(value) && Object.values(value).every(isCell)
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** A binary cell of these bytes. */
export function binaryCell(bytes: Uint8Array): BinaryCell {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] as number
    const b = bytes[i + 1]
    const c = bytes[i + 2]
    out += B64[a >> 2]
    out += B64[((a & 3) << 4) | ((b ?? 0) >> 4)]
    out += b === undefined ? '=' : B64[((b & 15) << 2) | ((c ?? 0) >> 6)]
    out += c === undefined ? '=' : B64[c & 63]
  }
  return { b64: out, bytes: bytes.length }
}

/** The bytes of a binary cell. */
export function cellBytes(cell: BinaryCell): Uint8Array {
  // the padding, cut by hand: /=+$/ takes quadratic time on a long run of '=' that is not at the end
  let end = cell.b64.length
  while (end > 0 && cell.b64.charCodeAt(end - 1) === 61) end--
  const text = cell.b64.slice(0, end)
  const out = new Uint8Array(Math.floor((text.length * 3) / 4))
  let acc = 0
  let bits = 0
  let at = 0
  for (const ch of text) {
    const v = B64.indexOf(ch)
    if (v < 0) throw new TypeError('Not base64')
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[at++] = (acc >> bits) & 255
    }
  }
  return out
}

export const listCell = (items: readonly Cell[]): ListCell => ({ list: items })
export const mapCell = (fields: CellMap): MapCell => ({ map: fields })
export const taggedCell = (tag: string, text: string): TaggedCell => ({ t: tag, v: text })

/** The text of a text or tagged cell; null for anything else. */
export function cellText(cell: Cell): string | null {
  if (typeof cell === 'string') return cell
  return isTaggedCell(cell) ? cell.v : null
}

/** The value at a field path inside a cell (`['address', 'city']`, list items by index); undefined when absent. */
export function cellAt(cell: Cell, path: readonly string[]): Cell | undefined {
  let at: Cell | undefined = cell
  for (const part of path) {
    if (at === undefined || at === null || typeof at === 'string') return undefined
    if (isMapCell(at)) at = Object.hasOwn(at.map, part) ? at.map[part] : undefined
    else if (isListCell(at)) at = /^(0|[1-9]\d*)$/.test(part) ? at.list[Number(part)] : undefined
    else return undefined
  }
  return at
}
