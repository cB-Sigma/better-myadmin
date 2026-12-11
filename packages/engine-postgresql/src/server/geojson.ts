/**
 * Records out as GeoJSON (RFC 7946): one Feature per row, the geometry of one spatial column in
 * WGS 84 longitude and latitude, the other columns as its properties. The coordinates are
 * transformed by PostGIS (`ST_Transform` to 4326) for the file only; what is stored does not change.
 * A value without a reference system (SRID 0), or with one PostGIS does not know, is written as it
 * is stored, and the file says how many there were (the `warnings` member of the collection).
 *
 * The features come through COPY like the rows of a CSV export: the file streams, a big table is
 * never held in memory.
 */
import type { Cell, PropertySpec } from '@bettermyadmin/engine-api'
import type { BulkFormat, OutputHandler } from '@bettermyadmin/engine-api/server'
import { pgConnection } from '@bettermyadmin/pg-dump'
import { quoteIdentAlways, quoteLiteral } from '@bettermyadmin/pg-sql'
import { PgEngineError } from './errors.ts'
import { readOptions } from './options.ts'
import type { PgSession } from './session.ts'
import { repOfOid } from './types.ts'

const refuse = (message: string): never => {
  throw new PgEngineError('other', message)
}

const OPTIONS: readonly PropertySpec[] = [
  {
    name: 'geometry',
    label: 'Geometry column',
    type: 'text',
    default: '',
    help: 'Empty: the first spatial column',
  },
]

export const GEOJSON_FORMAT: BulkFormat = {
  id: 'geojson',
  label: 'GeoJSON (RFC 7946, WGS 84)',
  options: OPTIONS,
  exportOnly: true,
  needs: 'types.spatial',
  extension: 'geojson',
  mimeType: 'application/geo+json',
}

const POSTGIS_SCHEMA = `
SELECT n.nspname
  FROM pg_catalog.pg_extension e
  JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
 WHERE e.extname = 'postgis'`

/** Row of a feature line: the first character says what was done to the geometry. */
const KEPT_NO_SRID = '1'
const KEPT_UNKNOWN_SRID = '2'

/** A column of what is exported: its name and whether it is spatial. */
export interface GeoJsonColumn {
  name: string
  spatial: boolean
}

/** Properties of a feature: jsonb_build_object takes at most 50 pairs, so in chunks joined by `||`. */
function propertiesOf(columns: readonly GeoJsonColumn[], p: string): string {
  const pairs = columns.map((c) => {
    const value = `bma_geojson_row.${quoteIdentAlways(c.name)}`
    // another spatial column is a property as its text: GeoJSON has one geometry per feature
    return `${quoteLiteral(c.name)}, ${c.spatial ? `${p}.st_asewkt((${value})::${p}.geometry)` : value}`
  })
  if (pairs.length === 0) return `'{}'::pg_catalog.jsonb`
  const chunks: string[] = []
  for (let i = 0; i < pairs.length; i += 50) {
    chunks.push(`pg_catalog.jsonb_build_object(${pairs.slice(i, i + 50).join(', ')})`)
  }
  return chunks.join(' || ')
}

/**
 * The COPY that writes one line per row: a flag (0 transformed, 1 no reference system, 2 one
 * PostGIS does not know) and the Feature as JSON. CSV with a quote and a delimiter that JSON text
 * never holds unescaped writes each line exactly as it is: jsonb's text has no raw line breaks.
 * Curves are written as the lines that approximate them, and the exterior rings of polygons
 * counterclockwise (RFC 7946, 3.1.6).
 */
export function geoJsonStatement(
  query: string,
  geometryColumn: string,
  properties: readonly GeoJsonColumn[],
  postgis: string,
): string {
  const p = quoteIdentAlways(postgis)
  const linear = (expr: string) =>
    `CASE WHEN ${p}.st_hasarc(${expr}) THEN ${p}.st_curvetoline(${expr}) ELSE ${expr} END`
  const ccw = (expr: string) =>
    `CASE WHEN ${p}.geometrytype(${expr}) IN ('POLYGON', 'MULTIPOLYGON') THEN ${p}.st_forcepolygonccw(${expr}) ELSE ${expr} END`
  const geometry = (expr: string) => `${p}.st_asgeojson(${ccw(`${linear(expr)}`)}, 9, 0)::pg_catalog.jsonb`
  return `COPY (
SELECT f.flag || pg_catalog.jsonb_build_object(
         'type', 'Feature',
         'geometry', CASE WHEN f.g IS NULL THEN NULL
                          WHEN f.flag = '0' THEN ${geometry(`${p}.st_transform(f.g, 4326)`)}
                          ELSE ${geometry('f.g')} END,
         'properties', ${propertiesOf(properties, p)})::pg_catalog.text
  FROM (${query}
) AS bma_geojson_row
 CROSS JOIN LATERAL (
   SELECT x.g,
          CASE WHEN x.g IS NULL THEN '0'
               WHEN ${p}.st_srid(x.g) = 0 THEN '${KEPT_NO_SRID}'
               WHEN NOT EXISTS (SELECT 1 FROM ${p}.spatial_ref_sys r WHERE r.srid = ${p}.st_srid(x.g))
                 THEN '${KEPT_UNKNOWN_SRID}'
               ELSE '0' END AS flag
     FROM (SELECT (bma_geojson_row.${quoteIdentAlways(geometryColumn)})::${p}.geometry AS g) AS x
 ) AS f
) TO STDOUT WITH (FORMAT csv, HEADER false, QUOTE E'\\x01', DELIMITER E'\\x02', ENCODING 'UTF8')`
}

/** The text of the warnings member, by what was kept as stored. */
export function geoJsonWarnings(noSrid: number, unknownSrid: number): string[] {
  const out: string[] = []
  if (noSrid > 0) {
    out.push(
      `${noSrid} geometr${noSrid === 1 ? 'y has' : 'ies have'} no reference system (SRID 0): the coordinates are written as stored, not as WGS 84 longitude and latitude`,
    )
  }
  if (unknownSrid > 0) {
    out.push(
      `${unknownSrid} geometr${unknownSrid === 1 ? 'y is' : 'ies are'} in a reference system PostGIS does not know (not in spatial_ref_sys): the coordinates are written as stored`,
    )
  }
  return out
}

/**
 * Writes the FeatureCollection of the rows of `query`. The caller has opened the transaction (a
 * read-only one for a query source) and checks the signal between pieces.
 */
export async function writeGeoJson(
  s: PgSession,
  query: string,
  given: Readonly<Record<string, Cell>> | undefined,
  out: OutputHandler,
  check: () => void,
): Promise<void> {
  const o = readOptions(OPTIONS, given)
  const conn = pgConnection(s.driver)
  const postgis = (await conn.query(POSTGIS_SCHEMA))[0]?.[0]
  if (postgis == null) return refuse('The PostGIS extension is not installed in this database')
  // the columns of the result, without running it: which of them are spatial
  const described = (
    await s.driver.query({ text: `SELECT * FROM (${query}\n) AS q LIMIT 0`, rowMode: 'array' })
  ).fields
  const types = await s.types()
  const spatial = described.filter((f) => repOfOid(types, f.dataTypeID) === 'geometry').map((f) => f.name)
  const wanted = typeof o.geometry === 'string' && o.geometry !== '' ? o.geometry : spatial[0]
  if (wanted === undefined) return refuse('GeoJSON needs a geometry or geography column in what is exported')
  if (!spatial.includes(wanted))
    return refuse(`"${wanted}" is not a geometry or geography column of what is exported`)
  const names = described.map((f) => f.name)
  const twice = names.find((n, i) => names.indexOf(n) !== i)
  if (twice !== undefined)
    return refuse(`Two columns of what is exported are named "${twice}": name them apart`)
  const properties = described
    .filter((f) => f.name !== wanted)
    .map((f) => ({ name: f.name, spatial: spatial.includes(f.name) }))
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  await out.write(encoder.encode('{"type":"FeatureCollection","features":[\n'))
  let first = true
  let noSrid = 0
  let unknownSrid = 0
  let rest = ''
  const line = async (text: string) => {
    if (text === '') return
    const flag = text[0]
    if (flag === KEPT_NO_SRID) noSrid++
    else if (flag === KEPT_UNKNOWN_SRID) unknownSrid++
    await out.write(encoder.encode(`${first ? '' : ',\n'}${text.slice(1)}`))
    first = false
  }
  for await (const piece of conn.copyOut(geoJsonStatement(query, wanted, properties, postgis))) {
    check()
    rest += decoder.decode(piece, { stream: true })
    const lines = rest.split('\n')
    rest = lines.pop() ?? ''
    for (const l of lines) await line(l)
  }
  rest += decoder.decode()
  await line(rest)
  const warnings = geoJsonWarnings(noSrid, unknownSrid)
  await out.write(
    encoder.encode(`\n]${warnings.length > 0 ? `,"warnings":${JSON.stringify(warnings)}` : ''}}\n`),
  )
}
