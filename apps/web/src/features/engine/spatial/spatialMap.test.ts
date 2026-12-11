import type { ColumnMeta } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { labelOf, mapData, mapValues, spatialColumns } from './spatialMap.ts'

const col = (name: string, rep: ColumnMeta['rep']): ColumnMeta => ({
  name,
  nativeType: rep,
  rep,
  nullable: true,
  source: null,
})
// SRID=4326;POINT(1 2)
const HEX = '0101000020E6100000000000000000F03F0000000000000040'
const item = (o: Partial<Parameters<typeof mapData>[0][number]>) => ({
  wkt: 'POINT(1 2)',
  srid: 4326,
  storedSrid: 4326,
  type: 'POINT',
  notes: [],
  ...o,
})

describe('the values of a map', () => {
  const columns = [col('id', 'integer'), col('g', 'geometry'), col('h', 'geometry')]
  const records = [{ values: ['1', HEX, 'POINT(1 2)'] }, { values: ['2', null, null] }]

  it('offers the columns whose values are the text of their bytes', () => {
    expect(spatialColumns(columns, records)).toEqual([1])
    expect(spatialColumns(columns, [])).toEqual([])
  })

  it('sends text or null', () => {
    expect(mapValues(records, 1)).toEqual([HEX, null])
    expect(mapValues([{ values: ['1', { b64: 'AA==', bytes: 1 }] }], 1)).toEqual([null])
  })

  it('labels a row by the text of a cell', () => {
    expect(labelOf('a')).toBe('a')
    expect(labelOf(null)).toBe('')
    expect(labelOf(undefined)).toBe('')
  })
})

describe('what the server prepared', () => {
  it('draws the values and uses the base map when every one is in a system it knows', () => {
    const d = mapData([item({}), item({ wkt: 'POINT(3 4)', srid: 3857, storedSrid: 3857 })], ['a', 'b'])
    expect(d.rows).toEqual([
      { wkt: 'POINT(1 2)', srid: 4326, label: 'a' },
      { wkt: 'POINT(3 4)', srid: 3857, label: 'b' },
    ])
    expect(d).toMatchObject({ drawn: 2, mappable: true })
  })

  it('draws a value without a known system as plain coordinates, without the map', () => {
    const d = mapData(
      [
        item({}),
        item({ srid: 0, storedSrid: 0 }),
        item({ srid: 999999, storedSrid: 999999, notes: ['unknown-srid'] }),
      ],
      [],
    )
    expect(d.mappable).toBe(false)
    expect(d.rows.map((r) => r.srid)).toEqual([4326, 0, 0])
    expect(d.notes.get('unknown-srid')).toBe(1)
  })

  it('counts the notes and draws nothing for a null, an empty or an undrawable value', () => {
    const d = mapData(
      [
        item({ wkt: null, type: null }),
        item({ wkt: 'POINT EMPTY' }),
        item({ wkt: null, type: 'TIN', notes: ['not-drawable'] }),
        item({ notes: ['reprojected', 'dimensions-dropped'], storedSrid: 27700 }),
        item({ notes: ['reprojected', 'curves-approximated'], storedSrid: 27700 }),
      ],
      [],
    )
    expect(d.drawn).toBe(2)
    expect(Object.fromEntries(d.notes)).toEqual({
      'not-drawable': 1,
      reprojected: 2,
      'dimensions-dropped': 1,
      'curves-approximated': 1,
    })
    expect(mapData([item({ wkt: null })], []).mappable).toBe(false)
  })
})
