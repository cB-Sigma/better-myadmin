import type { SpatialTypeFacts } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { editorInput, editorOutput, editorTakes } from './spatialEdit.ts'

const facts = (o: Partial<SpatialTypeFacts> = {}): SpatialTypeFacts => ({
  subtype: 'POINT',
  srid: 4326,
  dimensions: 'XY',
  geodetic: false,
  ...o,
})

describe('the geometry editor on a spatial column', () => {
  it('takes two-dimensional points, lines and polygons', () => {
    expect(editorTakes(facts(), '')).toBe(true)
    expect(editorTakes(facts(), 'SRID=4326;POINT(1 2)')).toBe(true)
    expect(editorTakes(facts({ subtype: 'GEOMETRY' }), 'POLYGON((0 0,1 0,1 1,0 0))')).toBe(true)
    expect(
      editorTakes(facts({ subtype: 'GEOMETRY' }), 'GEOMETRYCOLLECTION(POINT(1 2),LINESTRING(0 0,1 1))'),
    ).toBe(true)
  })

  it('leaves Z and M, curves, surfaces and empty values to the text field', () => {
    expect(editorTakes(facts({ dimensions: 'XYZ' }), '')).toBe(false)
    expect(editorTakes(facts({ subtype: 'GEOMETRY' }), 'POINT(1 2 3)')).toBe(false)
    expect(editorTakes(facts({ subtype: 'GEOMETRY' }), 'POINTM(1 2 3)')).toBe(false)
    expect(editorTakes(facts({ subtype: 'GEOMETRY' }), 'CIRCULARSTRING(0 0,1 1,2 0)')).toBe(false)
    expect(editorTakes(facts({ subtype: 'CIRCULARSTRING' }), '')).toBe(false)
    expect(editorTakes(facts({ subtype: 'GEOMETRY' }), 'POINT EMPTY')).toBe(false)
    expect(editorTakes(facts({ subtype: 'GEOMETRY' }), 'not a value')).toBe(false)
  })

  it('opens with the kind and the reference system of the column', () => {
    expect(editorInput(facts(), '')).toEqual({ columnType: 'POINT', value: "'',4326" })
    expect(editorInput(facts(), 'SRID=4326;POINT(1 2)')).toEqual({
      columnType: 'POINT',
      value: "'POINT(1 2)',4326",
    })
    expect(editorInput(facts({ subtype: 'GEOMETRY', srid: 0 }), 'SRID=27700;POINT(1 2)').value).toBe(
      "'POINT(1 2)',27700",
    )
    expect(editorInput(facts({ subtype: 'GEOMETRY', srid: 0 }), '')).toEqual({
      columnType: 'GEOMETRY',
      value: '',
    })
  })

  it('writes in the reference system of the column', () => {
    expect(editorOutput(facts(), "'POINT(3 4)',0")).toBe('SRID=4326;POINT(3 4)')
    expect(editorOutput(facts(), "'POINT(3 4)',3857")).toBe('SRID=4326;POINT(3 4)')
    expect(editorOutput(facts({ srid: 0 }), "'POINT(3 4)',3857")).toBe('SRID=3857;POINT(3 4)')
    expect(editorOutput(facts({ srid: 0 }), "'POINT(3 4)',0")).toBe('POINT(3 4)')
  })
})
