import type { EngineSpatialDisplayItem } from '@bettermyadmin/contracts'
import type { Cell, ColumnMeta, SpatialNote } from '@bettermyadmin/engine-api'
import { isSpatialHex } from '../../../lib/engine/grid.ts'

/** The most values one map takes (the server's limit for one request). */
export const MAP_VALUE_LIMIT = 2000

/** The reference systems the base map knows; a value in another one is drawn without the map. */
const MAP_SRIDS = new Set([4326, 3857])

interface Row {
  values: readonly Cell[]
}

/** The columns whose values on the page are spatial values as the text of their bytes. */
export function spatialColumns(columns: readonly ColumnMeta[], records: readonly Row[]): number[] {
  const out: number[] = []
  columns.forEach((c, i) => {
    if (c.rep !== 'geometry') return
    const found = records.some((r) => {
      const v = r.values[i]
      return typeof v === 'string' && isSpatialHex(v)
    })
    if (found) out.push(i)
  })
  return out
}

/** The values of one column as the server is asked to prepare them: text or null, the first ones. */
export function mapValues(records: readonly Row[], column: number): (string | null)[] {
  return records.slice(0, MAP_VALUE_LIMIT).map((r) => {
    const v = r.values[column]
    return typeof v === 'string' && v !== '' ? v : null
  })
}

/** The label of a row: the text of a cell, nothing for a structured or missing one. */
export function labelOf(cell: Cell | undefined): string {
  return typeof cell === 'string' ? cell : ''
}

export interface MapRow {
  wkt: string | null
  srid: number
  label: string
}

export interface MapData {
  rows: MapRow[]
  /** How many values are drawn. */
  drawn: number
  /** How many values carry each note. */
  notes: Map<SpatialNote, number>
  /** Every drawn value is in a reference system the base map knows. */
  mappable: boolean
}

/** An empty value has nothing to draw. */
const isEmpty = (wkt: string) => /^[A-Z]+ EMPTY$/.test(wkt)

/** What the server prepared, as the rows of the drawing and what to say about them. */
export function mapData(items: readonly EngineSpatialDisplayItem[], labels: readonly string[]): MapData {
  const notes = new Map<SpatialNote, number>()
  let drawn = 0
  let mappable = true
  const rows = items.map((item, i): MapRow => {
    for (const n of item.notes) notes.set(n, (notes.get(n) ?? 0) + 1)
    const wkt = item.wkt !== null && !isEmpty(item.wkt) ? item.wkt : null
    if (wkt !== null) {
      drawn++
      if (!MAP_SRIDS.has(item.srid)) mappable = false
    }
    return { wkt, srid: MAP_SRIDS.has(item.srid) ? item.srid : 0, label: labels[i] ?? '' }
  })
  return { rows, drawn, notes, mappable: mappable && drawn > 0 }
}
