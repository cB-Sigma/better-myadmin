import type { Cell, ColumnMeta, Representation } from '@bettermyadmin/engine-api'
import { isBinaryCell, isTaggedCell } from '@bettermyadmin/engine-api'

/**
 * Zoom search as data: which fields can be an axis, the number a value stands at on its axis, and
 * the points of a page of records. Dates and times are placed by their instant (milliseconds), so
 * an axis of them is a time line; anything else that is not a number is left out of the plot.
 * pma: resources/js/table/zoom_search.ts (the axis values), ZoomSearchController::getDataRows
 */

export type AxisKind = 'number' | 'time' | 'clock'

const KINDS: Partial<Record<Representation, AxisKind>> = {
  integer: 'number',
  decimal: 'number',
  float: 'number',
  date: 'time',
  timestamp: 'time',
  time: 'clock',
}

export const axisKind = (rep: Representation | undefined): AxisKind | null =>
  rep === undefined ? null : (KINDS[rep] ?? null)

const textOf = (cell: Cell): string | null => {
  if (cell === null || isBinaryCell(cell)) return null
  if (isTaggedCell(cell)) return typeof cell.v === 'string' ? cell.v : null
  return typeof cell === 'string' ? cell : null
}

/** An instant of a date or timestamp text as the engines print it; a text without a zone is read as UTC. */
export function instantOf(text: string): number | null {
  const m =
    /^(\d{4,})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d)(?::(\d\d)(\.\d+)?)?)?\s*(Z|[+-]\d\d(?::?\d\d)?)?$/.exec(
      text.trim(),
    )
  if (m === null) return null
  const [, y, mo, d, h = '00', mi = '00', s = '00', frac = '', zone] = m
  let offset = 'Z'
  if (zone !== undefined && zone !== 'Z') {
    const z = zone.replace(':', '')
    offset = `${z.slice(0, 3)}:${z.length > 3 ? z.slice(3, 5) : '00'}`
  }
  const v = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}${frac.slice(0, 4)}${offset}`)
  return Number.isNaN(v) ? null : v
}

/** The place of a value on an axis of this kind; null when it has none (NULL, infinity, text). */
export function axisValue(cell: Cell, kind: AxisKind): number | null {
  const text = textOf(cell)
  if (text === null || text.trim() === '') return null
  if (kind === 'number') {
    const n = Number(text)
    return Number.isFinite(n) ? n : null
  }
  if (kind === 'time') return instantOf(text)
  const m = /^(\d\d):(\d\d)(?::(\d\d(?:\.\d+)?))?/.exec(text.trim())
  return m === null ? null : Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0)
}

/** How an axis prints the number of a place. */
export function axisLabel(v: number, kind: AxisKind): string {
  if (kind === 'number') return String(v)
  if (kind === 'clock') {
    const h = Math.floor(v / 3600)
    const m = Math.floor((v % 3600) / 60)
    const s = Math.round(v % 60)
    return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':')
  }
  const iso = new Date(v).toISOString()
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.slice(0, 19).replace('T', ' ')
}

export interface ZoomPoint {
  x: number
  y: number
  /** The record's place in the page. */
  index: number
  label: string
}

/** The points of a page of records; a record without a place on both axes is not drawn. */
export function zoomPoints(
  columns: readonly Pick<ColumnMeta, 'name' | 'rep'>[],
  records: readonly { values: readonly Cell[] | Readonly<Record<string, Cell>> }[],
  x: string,
  y: string,
  label: string | null,
): ZoomPoint[] {
  const at = (name: string) => columns.findIndex((c) => c.name === name)
  const [xi, yi, li] = [at(x), at(y), label === null ? -1 : at(label)]
  const xk = axisKind(columns[xi]?.rep)
  const yk = axisKind(columns[yi]?.rep)
  if (xk === null || yk === null) return []
  const out: ZoomPoint[] = []
  records.forEach((r, index) => {
    if (!Array.isArray(r.values)) return
    const px = axisValue(r.values[xi] ?? null, xk)
    const py = axisValue(r.values[yi] ?? null, yk)
    if (px === null || py === null) return
    out.push({ x: px, y: py, index, label: li < 0 ? '' : (textOf(r.values[li] ?? null) ?? '') })
  })
  return out
}
