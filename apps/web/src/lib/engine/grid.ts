import type { GridCell } from '@bettermyadmin/contracts'
import {
  type Cell,
  type CellMap,
  type ColumnMeta,
  type FieldPath,
  type RecordData,
  type Representation,
  type ValueKinds,
  binaryCell,
  isBinaryCell,
  isListCell,
  isMapCell,
  isTaggedCell,
  taggedCell,
} from '@bettermyadmin/engine-api'
import { decodeEwkb } from './ewkb.ts'

/**
 * The results grid's reading of engine-neutral data: `ColumnMeta` and `Cell` envelopes
 * (docs/architecture/18-multi-engine.md#queries-and-results) turned into what a grid draws — per
 * column an alignment and an editor, per cell a text, its kind and whether it was cut.
 *
 * `toGridCell` maps a cell onto the shape the MySQL grid's cell renderer already draws, so one
 * renderer serves both; the MySQL grid itself keeps its server-built `GridData` and is not built
 * from this.
 */

/** How a cell is edited in place; `null`: read-only in the grid (its own page or dialog edits it). */
export type GridEditor =
  | 'text'
  | 'textarea'
  | 'number'
  | 'checkbox'
  | 'date'
  | 'time'
  | 'datetime'
  | 'json'
  | null

export interface NeutralColumn {
  index: number
  name: string
  nativeType: string
  rep: Representation
  /** Numbers end-aligned, as the MySQL grid aligns numeric columns. */
  align: 'start' | 'end'
  editor: GridEditor
  nullable: boolean | null
  /** The value comes from a field of a container: the grid may offer to edit it. */
  editable: boolean
  /** Why values of the column's type are not typed (a raster, a topology element); null: they are. */
  readOnly: string | null
  /**
   * What the field takes beside values of its own type (`ColumnMeta.valueKinds`: any storage class
   * in a SQLite column outside a STRICT table); null: what its type says and nothing else.
   */
  valueKinds: ValueKinds | null
}

const END_ALIGNED: ReadonlySet<Representation> = new Set(['integer', 'decimal', 'float'])
const EDITORS: Readonly<Record<Representation, GridEditor>> = {
  integer: 'number',
  decimal: 'number',
  float: 'number',
  boolean: 'checkbox',
  text: 'textarea',
  bytes: null,
  date: 'date',
  time: 'time',
  timestamp: 'datetime',
  interval: 'text',
  json: 'json',
  array: 'text',
  record: 'text',
  enum: 'text',
  geometry: null,
  opaque: 'text',
}

export interface NeutralColumnOptions {
  /**
   * The column's values are the hexadecimal text of their bytes, which the engine also reads back
   * from typed text ('SRID=4326;POINT(1 2)'): the cell edits as text. Without it the cell is not edited.
   */
  spatialText?: boolean
}

export function neutralColumn(
  meta: ColumnMeta,
  index: number,
  opts: NeutralColumnOptions = {},
): NeutralColumn {
  // a representation this build does not know edits as text (a newer server)
  let editor: GridEditor = Object.hasOwn(EDITORS, meta.rep) ? EDITORS[meta.rep] : 'text'
  if (meta.rep === 'geometry' && opts.spatialText === true) editor = 'text'
  // a field that takes any kind of value is typed whatever its type: bytes as hexadecimal digits
  if (editor === null && meta.valueKinds !== undefined) editor = 'text'
  // bytes are typed as hexadecimal digits, or read from a file
  if (editor === null && meta.rep === 'bytes') editor = 'text'
  // values made by the engine's functions are shown, never typed
  if (meta.readOnly !== undefined) editor = null
  return {
    index,
    name: meta.name,
    nativeType: meta.nativeType,
    rep: meta.rep,
    align: END_ALIGNED.has(meta.rep) ? 'end' : 'start',
    editor,
    nullable: meta.nullable,
    editable: meta.source !== null && editor !== null,
    readOnly: meta.readOnly ?? null,
    valueKinds: meta.valueKinds ?? null,
  }
}

// ── values of a chosen kind ────────────────────────────────────────────────────────────────────

/**
 * How a typed value is stored in a field that takes more than its type's own kind
 * (`NeutralColumn.valueKinds`): `OWN_KIND` is plain text, of which the field's type makes what it
 * makes of any value; `BYTES_KIND` is bytes, typed as hexadecimal digits; anything else is the tag
 * of a `TaggedCell`.
 */
export const OWN_KIND = ''
export const BYTES_KIND = '\u0000bytes'

/** The kinds a field offers, in the order a form lists them; only its own when it takes no other. */
export function kindsOf(column: Pick<NeutralColumn, 'valueKinds'>): string[] {
  const k = column.valueKinds
  if (k === null) return [OWN_KIND]
  return [OWN_KIND, ...k.tags, ...(k.bytes !== undefined ? [BYTES_KIND] : [])]
}

/** The kind a cell is of: what an editor of the cell starts with. */
export function kindOfCell(cell: Cell): string {
  if (isTaggedCell(cell)) return cell.t
  if (isBinaryCell(cell)) return BYTES_KIND
  return OWN_KIND
}

/** The kind a new value of the field starts as: bytes in a binary field that takes them, else its own. */
export const startKind = (column: Pick<NeutralColumn, 'valueKinds' | 'rep'>): string =>
  column.rep === 'bytes' && column.valueKinds?.bytes !== undefined ? BYTES_KIND : OWN_KIND

/** The bytes of a binary cell as hexadecimal digits; null when the cell holds only their beginning. */
export function hexOfBinary(cell: { b64: string; bytes: number }): string | null {
  let bin: string
  try {
    bin = atob(cell.b64)
  } catch {
    return null
  }
  if (bin.length !== cell.bytes) return null
  let out = ''
  for (let i = 0; i < bin.length; i++) out += bin.charCodeAt(i).toString(16).padStart(2, '0')
  return out
}

/**
 * Hexadecimal digits as a binary cell: `48656c6c6f`, with or without `0x` or `X'…'` around them,
 * spaces and line breaks between bytes allowed. Null when the text is not that.
 */
export function binaryFromHex(text: string): Cell | null {
  let digits = text.trim()
  const quoted = /^x'([\s\S]*)'$/i.exec(digits)
  if (quoted !== null) digits = quoted[1] as string
  else if (/^0x/i.test(digits)) digits = digits.slice(2)
  digits = digits.replace(/\s+/g, '')
  if (!/^(?:[0-9a-f]{2})*$/i.test(digits)) return null
  const bytes = new Uint8Array(digits.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(digits.slice(i * 2, i * 2 + 2), 16)
  return binaryCell(bytes)
}

/** A typed text as a cell of a kind; null when the text is not a value of that kind (bytes that are not hexadecimal). */
export function cellOfKind(kind: string, text: string): Cell | null {
  if (kind === OWN_KIND) return text
  if (kind === BYTES_KIND) return binaryFromHex(text)
  return taggedCell(kind, text)
}

/** What an editor shows of a cell: its text, or the hexadecimal digits of its bytes; null when it cannot be typed. */
export function typedText(cell: Cell): string | null {
  if (cell === null) return null
  if (typeof cell === 'string') return cell
  if (isTaggedCell(cell)) return cell.v
  if (isBinaryCell(cell)) return hexOfBinary(cell)
  return null
}

/** Whether two scalar cells are the same value of the same kind. */
export function sameCell(a: Cell, b: Cell): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a === 'string' || typeof b === 'string') return false
  if (isTaggedCell(a) && isTaggedCell(b)) return a.t === b.t && a.v === b.v
  if (isBinaryCell(a) && isBinaryCell(b)) return a.bytes === b.bytes && a.b64 === b.b64
  return false
}

export type CellKind = 'null' | 'empty' | 'text' | 'bytes' | 'list' | 'map' | 'tagged'

export interface CellView {
  kind: CellKind
  /** What the grid shows. For a list or a map: compact JSON of the structure. */
  text: string
  /** Shown as code (structured values, JSON columns). */
  code: 'json' | null
  /**
   * The value is longer than what is shown: cut by the server (`RecordData.truncated`) or by
   * `limitChars` here. A cut value must not be written back; the whole value is fetched to edit it.
   */
  truncated: boolean
  /** Only the server holds the rest: an edit has to fetch the value first. */
  partial: boolean
  /** A tagged scalar's tag ('objectId', 'decimal128'), shown as a hint. */
  tag: string | null
  /** A binary value's length in bytes. */
  bytes: number | null
}

export interface CellViewOptions {
  /** Cut longer texts for display (LimitChars); 0 or absent: whole. */
  limitChars?: number
  /** The server cut this value (the field is in `RecordData.truncated`). */
  partial?: boolean
}

const hex = (b64: string, max: number): string => {
  let bin: string
  try {
    bin = atob(b64)
  } catch {
    return ''
  }
  let out = ''
  for (let i = 0; i < bin.length && i < max; i++) out += bin.charCodeAt(i).toString(16).padStart(2, '0')
  return out
}

/** A structured cell as plain JSON-compatible data: scalars stay the server's text. */
export function cellToJson(cell: Cell): unknown {
  if (cell === null || typeof cell === 'string') return cell
  if (isBinaryCell(cell)) return { $binary: cell.b64 }
  if (isListCell(cell)) return cell.list.map(cellToJson)
  if (isMapCell(cell)) return Object.fromEntries(Object.entries(cell.map).map(([k, v]) => [k, cellToJson(v)]))
  if (isTaggedCell(cell)) return { [`$${cell.t}`]: cell.v }
  return null
}

/** Cuts at code points, never inside a surrogate pair. */
function cut(text: string, limit: number | undefined): { text: string; cut: boolean } {
  if (limit === undefined || limit <= 0 || text.length <= limit) return { text, cut: false }
  const chars = Array.from(text)
  if (chars.length <= limit) return { text, cut: false }
  return { text: `${chars.slice(0, limit).join('')}…`, cut: true }
}

/**
 * The text a spatial value is read and edited as. A `geometry` cell is the hexadecimal text of the
 * stored bytes; a value that is not (another engine's form, a value the server cut) stays as it is.
 */
export function spatialText(cell: string): string {
  return decodeEwkb(cell)?.ewkt ?? cell
}

/** Whether a cell is a spatial value as the hexadecimal text of its bytes. */
export function isSpatialHex(cell: string): boolean {
  return decodeEwkb(cell) !== null
}

/** What an editor starts from: a spatial value as its text, anything else as the cell holds it. */
export function editText(cell: Cell, column: Pick<NeutralColumn, 'rep'>): Cell {
  return typeof cell === 'string' && column.rep === 'geometry' ? spatialText(cell) : cell
}

export function cellView(
  cell: Cell,
  column: Pick<NeutralColumn, 'rep'> | null,
  opts: CellViewOptions = {},
): CellView {
  const partial = opts.partial === true
  const base = { code: null, truncated: partial, partial, tag: null, bytes: null } as const
  if (cell === null) return { ...base, kind: 'null', text: 'NULL', truncated: false, partial: false }
  if (typeof cell === 'string') {
    if (cell === '') return { ...base, kind: 'empty', text: '' }
    // a value the server cut is half a value: it cannot be read
    const c = cut(column?.rep === 'geometry' && !partial ? spatialText(cell) : cell, opts.limitChars)
    return {
      ...base,
      kind: 'text',
      text: c.text,
      truncated: partial || c.cut,
      code: column?.rep === 'json' ? 'json' : null,
    }
  }
  if (isBinaryCell(cell)) {
    // the first bytes as hex, like the MySQL grid with "Show binary contents"; the length says the rest
    const shown = 16
    const text = `0x${hex(cell.b64, shown)}${cell.bytes > shown ? '…' : ''}`
    return { ...base, kind: 'bytes', text, bytes: cell.bytes, truncated: partial || cell.bytes > shown }
  }
  if (isTaggedCell(cell)) {
    const c = cut(cell.v, opts.limitChars)
    return { ...base, kind: 'tagged', text: c.text, tag: cell.t, truncated: partial || c.cut }
  }
  const c = cut(JSON.stringify(cellToJson(cell)), opts.limitChars)
  return {
    ...base,
    kind: isListCell(cell) ? 'list' : 'map',
    text: c.text,
    code: 'json',
    truncated: partial || c.cut,
  }
}

/**
 * The cell as the grid's cell renderer draws it (`GridCell`: kind, td classes, text, original
 * length). Classes are the ones the MySQL grid uses for the same looks: `text-end` for numbers,
 * `null` for NULL, `truncated` for a cut value, `hex` for binary.
 */
export function toGridCell(view: CellView, column: Pick<NeutralColumn, 'align' | 'nullable'>): GridCell {
  const cls = ['data']
  if (column.align === 'end') cls.push('text-end')
  if (column.nullable === false) cls.push('not_null')
  if (view.kind === 'null') cls.push('null')
  if (view.kind === 'bytes') cls.push('hex')
  if (view.truncated) cls.push('truncated')
  if (view.kind === 'text' && /[\n\t]| {2}/.test(view.text)) cls.push('pre_wrap')
  return {
    k: view.kind === 'null' ? 'null' : view.kind === 'empty' ? 'empty' : 'v',
    cls: cls.join(' '),
    ...(view.kind === 'null' ? {} : { t: view.text }),
    ...(view.code !== null ? { code: view.code } : {}),
  }
}

export interface NeutralGrid {
  columns: NeutralColumn[]
  rows: CellView[][]
}

const pathKey = (p: FieldPath) => p.join('\u0000')

/**
 * A page of records as a grid. With `columns` the records are tabular (values in column order);
 * without, they are documents: the columns are the fields in order of first appearance, a field a
 * record lacks is shown as absent (an empty cell, not NULL).
 */
export function neutralGrid(
  columns: readonly ColumnMeta[] | null,
  records: readonly Pick<RecordData, 'values' | 'truncated'>[],
  opts: Pick<CellViewOptions, 'limitChars'> = {},
): NeutralGrid {
  if (columns !== null) {
    const cols = columns.map((c, i) => neutralColumn(c, i))
    return {
      columns: cols,
      rows: records.map((r) => {
        const cut = new Set((r.truncated ?? []).map(pathKey))
        const values = Array.isArray(r.values)
          ? (r.values as Cell[])
          : cols.map((c) => (r.values as CellMap)[c.name] ?? null)
        return cols.map((c, i) => cellView(values[i] ?? null, c, { ...opts, partial: cut.has(c.name) }))
      }),
    }
  }
  const names: string[] = []
  const seen = new Set<string>()
  for (const r of records) {
    if (Array.isArray(r.values)) continue
    for (const k of Object.keys(r.values)) {
      if (!seen.has(k)) {
        seen.add(k)
        names.push(k)
      }
    }
  }
  const reps = new Map<string, Representation>()
  for (const r of records) {
    if (Array.isArray(r.values)) continue
    for (const [k, v] of Object.entries(r.values as CellMap))
      if (!reps.has(k) && v !== null) reps.set(k, repOf(v))
  }
  const cols: NeutralColumn[] = names.map((name, index) => {
    const rep = reps.get(name) ?? 'opaque'
    return {
      index,
      name,
      nativeType: '',
      rep,
      align: 'start',
      editor: null,
      nullable: null,
      editable: false,
      readOnly: null,
      valueKinds: null,
    }
  })
  return {
    columns: cols,
    rows: records.map((r) => {
      const cut = new Set((r.truncated ?? []).map(pathKey))
      const map = Array.isArray(r.values) ? {} : (r.values as CellMap)
      return cols.map((c) =>
        Object.hasOwn(map, c.name)
          ? cellView(map[c.name] ?? null, c, { ...opts, partial: cut.has(c.name) })
          : ABSENT,
      )
    }),
  }
}

/** A field the record does not have. */
const ABSENT: CellView = {
  kind: 'empty',
  text: '',
  code: null,
  truncated: false,
  partial: false,
  tag: null,
  bytes: null,
}

function repOf(cell: Exclude<Cell, null>): Representation {
  if (typeof cell === 'string') return 'text'
  if (isBinaryCell(cell)) return 'bytes'
  if (isListCell(cell)) return 'array'
  if (isMapCell(cell)) return 'record'
  return 'opaque'
}
