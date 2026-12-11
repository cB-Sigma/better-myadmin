import type { SpatialTypeFacts } from '@bettermyadmin/engine-api'
import { splitEwkt } from '../../../lib/engine/ewkb.ts'
import { GIS_TYPES, parseGeom, parseWktAndSrid } from '../../gis/gis'

/**
 * The geometry editor draws points, lines and polygons (and their multiples and collections) in two
 * dimensions. A column with Z or M coordinates, and a value it cannot read whole (curves, surfaces,
 * three or four coordinates), are typed as text instead.
 */
export function editorTakes(facts: SpatialTypeFacts, text: string): boolean {
  if (facts.dimensions !== 'XY') return false
  if (facts.subtype !== 'GEOMETRY' && !(GIS_TYPES as readonly string[]).includes(facts.subtype)) return false
  if (text.trim() === '') return true
  const { wkt } = splitEwkt(text)
  // three numbers in a row are a coordinate with Z or M
  if (/[-+.\deE]+\s+[-+.\deE]+\s+[-+.\deE]+/.test(wkt)) return false
  if (/\bEMPTY\b/i.test(wkt)) return false
  const geom = parseGeom(wkt)
  return geom !== null && (GIS_TYPES as readonly string[]).includes(geom.type)
}

/** What the geometry editor is opened with: the kind the column fixes and `'WKT',srid`. */
export function editorInput(facts: SpatialTypeFacts, text: string): { columnType: string; value: string } {
  const { srid, wkt } = splitEwkt(text)
  const used = facts.srid !== 0 ? facts.srid : srid
  return {
    columnType: facts.subtype,
    value: text.trim() === '' ? (used !== 0 ? `'',${used}` : '') : `'${wkt}',${used}`,
  }
}

/**
 * The text written for what the editor answered (`'WKT',srid`). A column that fixes a reference
 * system is written in it whatever the editor's field says: the server would refuse another one.
 */
export function editorOutput(facts: SpatialTypeFacts, result: string): string {
  const { wkt, srid } = parseWktAndSrid(result)
  const used = facts.srid !== 0 ? facts.srid : Number.parseInt(srid, 10) || 0
  return used !== 0 ? `SRID=${used};${wkt}` : wkt
}
