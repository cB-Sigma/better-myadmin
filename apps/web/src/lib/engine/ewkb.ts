/**
 * Well-known binary, with the extensions spatial databases add to it (a reference system, Z and M
 * coordinates, curves), read into the text form people write. A `geometry` cell arrives as the
 * hexadecimal text of these bytes: that is the stored value with nothing rounded, and this module
 * turns it into something to read and to edit.
 *
 * The text is exact: a coordinate is printed with the fewest digits that read back as the same
 * double, so writing the text back stores the same bytes.
 */

export type SpatialDimensions = 'XY' | 'XYZ' | 'XYM' | 'XYZM'

export interface SpatialValue {
  /** 0: the value names no reference system. */
  srid: number
  /** 'POINT', 'MULTIPOLYGON', 'CIRCULARSTRING', … of the outermost geometry. */
  type: string
  dimensions: SpatialDimensions
  /** The text without the reference system: 'POINT(1 2)', 'POINTM(1 2 3)', 'POLYGON EMPTY'. */
  wkt: string
  /** With it: 'SRID=4326;POINT(1 2)'. Equal to `wkt` when `srid` is 0. */
  ewkt: string
  /** Has arcs somewhere inside. */
  curved: boolean
  empty: boolean
}

const NAMES: Readonly<Record<number, string>> = {
  1: 'POINT',
  2: 'LINESTRING',
  3: 'POLYGON',
  4: 'MULTIPOINT',
  5: 'MULTILINESTRING',
  6: 'MULTIPOLYGON',
  7: 'GEOMETRYCOLLECTION',
  8: 'CIRCULARSTRING',
  9: 'COMPOUNDCURVE',
  10: 'CURVEPOLYGON',
  11: 'MULTICURVE',
  12: 'MULTISURFACE',
  15: 'POLYHEDRALSURFACE',
  16: 'TIN',
  17: 'TRIANGLE',
}
const CURVED = new Set([8, 9, 10, 11, 12])
/** Members written without their own name inside these: a line in a compound curve, a polygon in a multi-surface. */
const PLAIN_MEMBER: Readonly<Record<number, number>> = { 9: 2, 10: 2, 11: 2, 12: 3 }

const Z = 0x80000000
const M = 0x40000000
const SRID = 0x20000000

class Malformed extends Error {}

/** A coordinate as the shortest text that reads back as the same double. */
export function coordinateText(v: number): string {
  if (Object.is(v, -0)) return '-0'
  if (Number.isNaN(v)) return 'NaN'
  if (v === Number.POSITIVE_INFINITY) return 'Infinity'
  if (v === Number.NEGATIVE_INFINITY) return '-Infinity'
  return String(v)
}

interface Node {
  code: number
  hasZ: boolean
  hasM: boolean
  srid: number | null
  body: string | null
  curved: boolean
}

function bytesOf(hex: string): Uint8Array | null {
  if (hex.length < 10 || hex.length % 2 !== 0 || !/^[0-9A-Fa-f]+$/.test(hex)) return null
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function read(view: DataView, at: { pos: number }, depth: number): Node {
  if (depth > 32) throw new Malformed()
  const need = (n: number) => {
    if (at.pos + n > view.byteLength) throw new Malformed()
  }
  need(5)
  const order = view.getUint8(at.pos)
  if (order !== 0 && order !== 1) throw new Malformed()
  const little = order === 1
  let raw = view.getUint32(at.pos + 1, little)
  at.pos += 5
  let hasZ = (raw & Z) !== 0
  let hasM = (raw & M) !== 0
  const hasSrid = (raw & SRID) !== 0
  raw = raw & 0x0fffffff
  // the standard's own way to say the dimensions: 1001 a point with Z, 2001 with M, 3001 with both
  if (raw >= 1000 && raw < 4000) {
    const group = Math.floor(raw / 1000)
    hasZ = hasZ || group === 1 || group === 3
    hasM = hasM || group === 2 || group === 3
    raw %= 1000
  }
  const code = raw
  if (NAMES[code] === undefined) throw new Malformed()
  let srid: number | null = null
  if (hasSrid) {
    need(4)
    srid = view.getInt32(at.pos, little)
    at.pos += 4
  }
  const width = 2 + (hasZ ? 1 : 0) + (hasM ? 1 : 0)
  const point = (): string | null => {
    need(8 * width)
    const c: number[] = []
    for (let i = 0; i < width; i++) c.push(view.getFloat64(at.pos + 8 * i, little))
    at.pos += 8 * width
    // an empty point is stored as coordinates that are not numbers
    if (c.every((v) => Number.isNaN(v))) return null
    return c.map(coordinateText).join(' ')
  }
  const count = (): number => {
    need(4)
    const n = view.getUint32(at.pos, little)
    at.pos += 4
    // every item takes at least a byte: a count beyond the rest of the bytes is not one
    if (n > view.byteLength - at.pos) throw new Malformed()
    return n
  }
  const points = (): string | null => {
    const n = count()
    if (n === 0) return null
    const out: string[] = []
    for (let i = 0; i < n; i++) out.push(point() ?? 'NaN NaN')
    return `(${out.join(',')})`
  }
  const rings = (): string | null => {
    const n = count()
    if (n === 0) return null
    const out: string[] = []
    for (let i = 0; i < n; i++) out.push(points() ?? '()')
    return `(${out.join(',')})`
  }
  const node: Node = { code, hasZ, hasM, srid, body: null, curved: CURVED.has(code) }
  if (code === 1) {
    const p = point()
    node.body = p === null ? null : `(${p})`
  } else if (code === 2 || code === 8) node.body = points()
  else if (code === 3 || code === 17) node.body = rings()
  else {
    const n = count()
    const parts: string[] = []
    for (let i = 0; i < n; i++) {
      const child = read(view, at, depth + 1)
      if (child.curved) node.curved = true
      const named =
        // a collection names every member; the others only those that are not their plain kind
        code === 7 || (PLAIN_MEMBER[code] !== undefined && child.code !== PLAIN_MEMBER[code])
      if (named) parts.push(textOf(child, hasM && !hasZ))
      else if (child.body === null) parts.push('EMPTY')
      // the points of a multi-point are written bare: MULTIPOINT(1 2,3 4)
      else parts.push(code === 4 ? child.body.slice(1, -1) : child.body)
    }
    node.body = n === 0 ? null : `(${parts.join(',')})`
  }
  return node
}

/** `POINT(1 2)`, `POINTM(1 2 3)`, `POLYGON EMPTY`: M alone is in the name, Z shows by the count. */
function textOf(n: Node, mOnly: boolean): string {
  const name = `${NAMES[n.code]}${mOnly ? 'M' : ''}`
  return n.body === null ? `${name} EMPTY` : `${name}${n.body}`
}

/** The value of a hexadecimal well-known binary text; null when the text is not one. */
export function decodeEwkb(hex: string): SpatialValue | null {
  const bytes = bytesOf(hex)
  if (bytes === null) return null
  const at = { pos: 0 }
  let node: Node
  try {
    node = read(new DataView(bytes.buffer), at, 0)
  } catch {
    return null
  }
  // bytes after the value: not a value this module should claim to have read
  if (at.pos !== bytes.length) return null
  const wkt = textOf(node, node.hasM && !node.hasZ)
  const srid = node.srid !== null && node.srid > 0 ? node.srid : 0
  return {
    srid,
    type: NAMES[node.code] as string,
    dimensions: node.hasZ ? (node.hasM ? 'XYZM' : 'XYZ') : node.hasM ? 'XYM' : 'XY',
    wkt,
    ewkt: srid === 0 ? wkt : `SRID=${srid};${wkt}`,
    curved: node.curved,
    empty: node.body === null,
  }
}

/** `SRID=4326;POINT(1 2)` or `POINT(1 2)` taken apart; the reference system is 0 when the text names none. */
export function splitEwkt(text: string): { srid: number; wkt: string } {
  const m = /^\s*SRID\s*=\s*(\d+)\s*;\s*([\s\S]*)$/i.exec(text)
  return m === null ? { srid: 0, wkt: text.trim() } : { srid: Number(m[1]), wkt: (m[2] as string).trim() }
}
