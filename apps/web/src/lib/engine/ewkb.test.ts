import { describe, expect, it } from 'vitest'
import { coordinateText, decodeEwkb, splitEwkt } from './ewkb.ts'
import vectors from './ewkb.vectors.json' with { type: 'json' }

/**
 * `ewkb.vectors.json` is what PostGIS 3.5 itself answers: `encode(ST_AsEWKB(g), 'hex')` and
 * `ST_AsEWKT(g, 17)` of one value of every kind, dimension and nesting.
 */
const VECTORS = vectors as [hex: string, ewkt: string][]
/** Where PostGIS and this module print the same number differently; both texts read as the same double. */
const OWN_NUMBERS: Record<string, string> = {
  'POINT(0 1e+300)': 'POINT(-0 1e+300)',
  'POINT(123456789.12345679 -0.0000001)': 'POINT(123456789.12345679 -1e-7)',
}

describe('decodeEwkb', () => {
  it('has a vector of every kind', () => {
    expect(VECTORS.length).toBe(27)
  })
  it.each(VECTORS)('%s reads as the text PostGIS prints', (hex, ewkt) => {
    expect(decodeEwkb(hex)?.ewkt).toBe(OWN_NUMBERS[ewkt] ?? ewkt)
    // the server prints the bytes in capitals
    expect(decodeEwkb(hex.toUpperCase())?.ewkt).toBe(OWN_NUMBERS[ewkt] ?? ewkt)
  })

  it('says the reference system, the kind, the dimensions and whether there are arcs', () => {
    const at = (text: string) => decodeEwkb((VECTORS.find(([, e]) => e === text) as [string, string])[0])
    expect(at('SRID=4326;POINT(1.5 -2.25)')).toEqual({
      srid: 4326,
      type: 'POINT',
      dimensions: 'XY',
      wkt: 'POINT(1.5 -2.25)',
      ewkt: 'SRID=4326;POINT(1.5 -2.25)',
      curved: false,
      empty: false,
    })
    expect(at('POINT(1 2 3)')).toMatchObject({ srid: 0, dimensions: 'XYZ' })
    expect(at('SRID=4326;POINTM(1 2 9)')).toMatchObject({ dimensions: 'XYM', wkt: 'POINTM(1 2 9)' })
    expect(at('POINT(1 2 3 9)')).toMatchObject({ dimensions: 'XYZM' })
    expect(at('POINT EMPTY')).toMatchObject({ empty: true, type: 'POINT' })
    expect(at('SRID=4326;POLYGON EMPTY')).toMatchObject({ empty: true, srid: 4326 })
    expect(at('CIRCULARSTRING(0 0,1 1,2 0)')).toMatchObject({ curved: true, type: 'CIRCULARSTRING' })
    expect(at('MULTICURVE((0 0,5 5),CIRCULARSTRING(4 0,4 4,8 4))')).toMatchObject({ curved: true })
    expect(at('LINESTRING(0 0,1 1,2 0)')).toMatchObject({ curved: false })
  })

  it('reads the standard forms too: big-endian bytes and dimensions said by the type number', () => {
    // ST_AsEWKB(…, 'XDR') and ST_AsBinary of a point with Z
    expect(decodeEwkb('0020000001000010e63ff00000000000004000000000000000')?.ewkt).toBe(
      'SRID=4326;POINT(1 2)',
    )
    expect(decodeEwkb('01e9030000000000000000f03f00000000000000400000000000000840')).toMatchObject({
      wkt: 'POINT(1 2 3)',
      dimensions: 'XYZ',
    })
  })

  it('answers null for what is not such a value', () => {
    for (const text of [
      '',
      'POINT(1 2)',
      '0101',
      '01010000',
      // a byte short, a byte too many
      '0101000000000000000000f03f00000000000000',
      '0101000000000000000000f03f000000000000004000',
      // a byte order and a kind that do not exist
      '0201000000000000000000f03f0000000000000040',
      '0163000000000000000000f03f0000000000000040',
      // a count far beyond the bytes that follow
      '0102000000ffffffff',
      'zz01000000000000000000f03f0000000000000040',
    ])
      expect(decodeEwkb(text), text).toBeNull()
  })

  it('does not follow nesting without end', () => {
    // a collection of a collection of …: 40 levels
    const level = '010700000001000000'
    expect(decodeEwkb(`${level.repeat(40)}010700000000000000`)).toBeNull()
    expect(decodeEwkb(`${level.repeat(5)}010700000000000000`)?.wkt).toBe(
      `${'GEOMETRYCOLLECTION('.repeat(5)}GEOMETRYCOLLECTION EMPTY${')'.repeat(5)}`,
    )
  })
})

describe('coordinateText', () => {
  it('prints a double so that it reads back as itself', () => {
    for (const v of [
      0.1, 0.30000000000000004, 1e300, -1e-7, 123456789.12345679, 5e-324, 1.7976931348623157e308, 0,
    ])
      expect(Number(coordinateText(v))).toBe(v)
    expect(coordinateText(-0)).toBe('-0')
    expect(coordinateText(Number.NaN)).toBe('NaN')
  })
})

describe('splitEwkt', () => {
  it('takes the reference system off the text', () => {
    expect(splitEwkt('SRID=4326;POINT(1 2)')).toEqual({ srid: 4326, wkt: 'POINT(1 2)' })
    expect(splitEwkt(' srid = 27700 ; POINT(1 2) ')).toEqual({ srid: 27700, wkt: 'POINT(1 2)' })
    expect(splitEwkt('POINT(1 2)')).toEqual({ srid: 0, wkt: 'POINT(1 2)' })
  })
})
