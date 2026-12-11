import type { ObjectRef, SpatialDisplayItem, SpatialNote, SpatialTypeFacts } from '@bettermyadmin/engine-api'
import type { Session, SpatialPort } from '@bettermyadmin/engine-api/server'
import { quoteIdentAlways } from '@bettermyadmin/pg-sql'
import { PgEngineError } from './errors.ts'
import { pg } from './session.ts'

/**
 * PostGIS values for a map (docs/architecture/18-multi-engine.md#postgis). A stored value is never
 * changed: `display` reads the values it is given and answers with a flat, straight-edged copy in a
 * reference system every viewer knows.
 */

/** The most values one call prepares: a page of a result. */
export const MAX_SPATIAL_VALUES = 2000

/** The schema the extension's functions and types live in ('public' unless it was installed elsewhere). */
const POSTGIS_SCHEMA = `
SELECT n.nspname
  FROM pg_catalog.pg_extension e
  JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
 WHERE e.extname = 'postgis'`

/**
 * Per value: arcs become segments, Z and M are dropped, and a reference system other than WGS 84,
 * web Mercator or "none" is reprojected to WGS 84 when the server knows its definition. The text is
 * written with 15 significant digits: enough for a drawing, and not what an edit writes back.
 */
const display = (g: string) => `
SELECT CASE WHEN a.g IS NULL OR ${g}.ST_IsEmpty(a.g) THEN NULL ELSE ${g}.ST_AsText(c.d, 15) END,
       ${g}.ST_SRID(c.d),
       ${g}.ST_SRID(a.g),
       ${g}.GeometryType(a.g),
       ${g}.ST_HasArc(a.g),
       ${g}.ST_NDims(a.g),
       c.known
  FROM pg_catalog.unnest($1::pg_catalog.text[]) WITH ORDINALITY AS v(t, i)
  CROSS JOIN LATERAL (SELECT v.t::${g}.geometry AS g) a
  CROSS JOIN LATERAL (SELECT ${g}.ST_Force2D(${g}.ST_CurveToLine(a.g)) AS f) b
  CROSS JOIN LATERAL (
    SELECT k.known,
           CASE WHEN k.known AND ${g}.ST_SRID(b.f) NOT IN (0, 4326, 3857)
                THEN ${g}.ST_Transform(b.f, 4326) ELSE b.f END AS d
      FROM (SELECT ${g}.ST_SRID(b.f) = 0
                   OR EXISTS (SELECT 1 FROM ${g}.spatial_ref_sys r WHERE r.srid = ${g}.ST_SRID(b.f)) AS known) k
  ) c
 ORDER BY v.i`

/** Kinds the flat viewer has no drawing for: their faces are not polygons of a collection. */
const NOT_DRAWABLE = new Set(['POLYHEDRALSURFACE', 'TIN', 'TRIANGLE'])

/** A PostgreSQL text array literal of nullable texts. */
function textArray(values: readonly (string | null)[]): string {
  return `{${values
    .map((v) => (v === null ? 'NULL' : `"${v.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`))
    .join(',')}}`
}

export function createSpatialPort(): SpatialPort {
  return {
    async display(
      session: Session,
      _namespace: ObjectRef,
      values: readonly (string | null)[],
    ): Promise<SpatialDisplayItem[]> {
      if (values.length > MAX_SPATIAL_VALUES)
        throw new PgEngineError('invalid-value', `At most ${MAX_SPATIAL_VALUES} values are prepared at once`)
      if (values.length === 0) return []
      const s = pg(session)
      const schema = (await s.row(POSTGIS_SCHEMA, [], 'spatial'))?.[0]
      if (schema == null)
        throw new PgEngineError('not-found', 'The PostGIS extension is not installed in this database')
      const rows = await s.rows(display(quoteIdentAlways(schema)), [textArray(values)], 'spatial')
      return rows.map((r): SpatialDisplayItem => {
        const type = r[3]
        if (type == null) return { wkt: null, srid: 0, storedSrid: 0, type: null, notes: [] }
        const srid = Number(r[1])
        const storedSrid = Number(r[2])
        const notes: SpatialNote[] = []
        if (srid !== storedSrid) notes.push('reprojected')
        if (r[4] === 't') notes.push('curves-approximated')
        if (Number(r[5]) > 2) notes.push('dimensions-dropped')
        if (r[6] !== 't') notes.push('unknown-srid')
        // 'POLYHEDRALSURFACEZ', 'TINM': the suffix says the dimensions
        if (NOT_DRAWABLE.has(type.replace(/(ZM|Z|M)$/, ''))) notes.push('not-drawable')
        return { wkt: notes.includes('not-drawable') ? null : (r[0] ?? null), srid, storedSrid, type, notes }
      })
    },
  }
}

const SUBTYPE = /^(geometry|geography)\s*(?:\(\s*([A-Za-z]+)\s*(?:,\s*(\d+)\s*)?\))?$/i

/**
 * What a column's declaration fixes, read from the type as `format_type` prints it:
 * 'geometry(PointZ,4326)', 'geography(MultiPolygon,4326)', 'geometry'. Null for any other type.
 */
export function spatialFactsOf(nativeType: string): SpatialTypeFacts | null {
  // a schema-qualified name keeps its last part: 'postgis.geometry(Point,4326)'
  const bare = nativeType.trim().replace(/^(?:"[^"]+"|[A-Za-z_][\w$]*)\./, '')
  const m = SUBTYPE.exec(bare)
  if (m === null) return null
  const geodetic = (m[1] as string).toLowerCase() === 'geography'
  let subtype = (m[2] ?? 'Geometry').toUpperCase()
  let dimensions: SpatialTypeFacts['dimensions'] = 'XY'
  // no kind's own name ends in Z or M: a trailing one says the dimensions
  if (subtype.endsWith('ZM')) dimensions = 'XYZM'
  else if (subtype.endsWith('Z')) dimensions = 'XYZ'
  else if (subtype.endsWith('M')) dimensions = 'XYM'
  subtype = subtype.slice(0, subtype.length - (dimensions.length - 2))
  // a geography without a declared reference system is WGS 84
  const srid = m[3] !== undefined ? Number(m[3]) : geodetic ? 4326 : 0
  return { subtype, srid, dimensions, geodetic }
}
