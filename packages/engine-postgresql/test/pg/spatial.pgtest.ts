import { type Cell, type Filter, type ObjectRef, ref } from '@bettermyadmin/engine-api'
import type { BulkExportRequest, Session } from '@bettermyadmin/engine-api/server'
import pgDriver from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import { spatialFactsOf } from '../../src/server/spatial.ts'
import {
  HOST,
  PORT,
  SUPER,
  admin,
  collect,
  dbScope,
  dropDatabase,
  freshDatabase,
  named,
  request,
  rowsOf,
  sql,
} from './support.ts'

/**
 * PostGIS values through the engine: needs a server that has the extension to install (the
 * `postgis` profile of docker/dev.compose.yml, port 5420). On a server without it the file is
 * skipped as a whole.
 */
async function postgisAvailable(): Promise<boolean> {
  const client = new pgDriver.Client({
    host: HOST,
    port: PORT,
    user: SUPER.user,
    password: SUPER.password,
    database: 'postgres',
  })
  try {
    await client.connect()
    const r = await client.query("SELECT 1 FROM pg_catalog.pg_available_extensions WHERE name = 'postgis'")
    return r.rowCount === 1
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}
const HAS_POSTGIS = await postgisAvailable()

const DB = named('spatial')
const PLAIN_DB = named('nospatial')
const engine = createPostgresqlEngine()
const { connector, data } = engine
const tbl = (name: string): ObjectRef => ref(1, ['database', DB], ['schema', 'public'], ['table', name])
const dbRef = ref(1, ['database', DB])
const set = (field: string, value: Cell) => ({ field: [field], value })
let s: Session

/** Values as PostGIS reads them, each with what the stored value must print as. */
const SHAPES: [id: number, input: string, ewkt: string][] = [
  [1, 'SRID=4326;POINT(1.5 -2.25)', 'SRID=4326;POINT(1.5 -2.25)'],
  [2, 'SRID=4326;POINT Z (1 2 3)', 'SRID=4326;POINT(1 2 3)'],
  [3, 'SRID=4326;POINT M (1 2 9)', 'SRID=4326;POINTM(1 2 9)'],
  [4, 'SRID=4326;POINT ZM (1 2 3 9)', 'SRID=4326;POINT(1 2 3 9)'],
  [5, 'SRID=4326;POLYGON EMPTY', 'SRID=4326;POLYGON EMPTY'],
  [
    6,
    'SRID=4326;GEOMETRYCOLLECTION(POINT(1 2),LINESTRING(0 0,1 1),POLYGON((0 0,4 0,4 4,0 4,0 0),(1 1,2 1,2 2,1 1)))',
    'SRID=4326;GEOMETRYCOLLECTION(POINT(1 2),LINESTRING(0 0,1 1),POLYGON((0 0,4 0,4 4,0 4,0 0),(1 1,2 1,2 2,1 1)))',
  ],
  [7, 'SRID=4326;CIRCULARSTRING(0 0,1 1,2 0)', 'SRID=4326;CIRCULARSTRING(0 0,1 1,2 0)'],
  [8, 'SRID=27700;POINT(530000 180000)', 'SRID=27700;POINT(530000 180000)'],
  [9, 'POINT(0.1 0.30000000000000004)', 'POINT(0.1 0.30000000000000004)'],
  [10, 'SRID=4326;TIN(((0 0,0 1,1 0,0 0)))', 'SRID=4326;TIN(((0 0,0 1,1 0,0 0)))'],
  [11, 'SRID=999999;POINT(1 2)', 'SRID=999999;POINT(1 2)'],
]

async function truth(text: string): Promise<Cell[][]> {
  return rowsOf(await collect(s.execute(sql(text))))
}

describe.skipIf(!HAS_POSTGIS)('PostGIS', () => {
  beforeAll(async () => {
    await freshDatabase(DB)
    await freshDatabase(PLAIN_DB)
    await admin(
      DB,
      `CREATE EXTENSION postgis;
       CREATE TABLE shapes (id integer PRIMARY KEY, g geometry, note text);
       CREATE TABLE places (
         id integer PRIMARY KEY,
         name text,
         at geometry(Point,4326),
         spot geography(Point,4326),
         area geometry(PolygonZ,3857)
       );
       CREATE INDEX places_at_gist ON places USING gist (at);
       CREATE INDEX places_spot_spgist ON places USING spgist (at);
       CREATE INDEX places_at_brin ON places USING brin (at);
       INSERT INTO places (id, name, at, spot) VALUES
         (1, 'Greenwich', 'SRID=4326;POINT(0 51.48)', 'SRID=4326;POINT(0 51.48)'),
         (2, 'Paris', 'SRID=4326;POINT(2.35 48.85)', 'SRID=4326;POINT(2.35 48.85)'),
         (3, 'Sydney', 'SRID=4326;POINT(151.2 -33.87)', 'SRID=4326;POINT(151.2 -33.87)'),
         (4, 'Nowhere', NULL, NULL);`,
    )
    s = await connector.open(request(dbScope(DB)))
  })
  afterAll(async () => {
    s?.release()
    await connector.closeAll?.()
    await dropDatabase(DB)
    await dropDatabase(PLAIN_DB)
  })

  it('has the capability only in a database that has the extension', async () => {
    expect((await engine.capabilities(s)).has('types.spatial')).toBe(true)
    const other = await connector.open(request(dbScope(PLAIN_DB)))
    try {
      expect((await engine.capabilities(other)).has('types.spatial')).toBe(false)
      await expect(
        engine.feature('spatial')?.display(other, dbRef, ['0101000000000000000000F03F0000000000000040']),
      ).rejects.toThrow(/PostGIS/)
    } finally {
      other.release()
    }
  })

  it('describes the declaration of a spatial column', async () => {
    const page = await data.browse(s, {
      container: tbl('places'),
      filter: null,
      sort: [],
      page: { offset: 0, limit: 10 },
    })
    const cols = new Map(page.columns?.map((c) => [c.name, c]))
    expect(cols.get('at')).toMatchObject({ nativeType: 'geometry(Point,4326)', rep: 'geometry' })
    expect(cols.get('spot')).toMatchObject({ nativeType: 'geography(Point,4326)', rep: 'geometry' })
    const at = await engine.types.describe(s, dbRef, 'geometry(Point,4326)')
    expect(at.editor).toBe('geometry')
    expect(at.spatial).toEqual({ subtype: 'POINT', srid: 4326, dimensions: 'XY', geodetic: false })
    expect(at.operators.map((o) => o.op)).toEqual([
      'stIntersects',
      'stWithin',
      'stContains',
      'stDWithin',
      'stBbox',
      'isNull',
      'isNotNull',
    ])
    const spot = await engine.types.describe(s, dbRef, 'geography(Point,4326)')
    expect(spot.spatial).toEqual({ subtype: 'POINT', srid: 4326, dimensions: 'XY', geodetic: true })
    expect(spot.operators.map((o) => o.op)).toEqual([
      'stIntersects',
      'stDWithin',
      'stBbox',
      'isNull',
      'isNotNull',
    ])
    expect((await engine.types.describe(s, dbRef, 'geometry(PolygonZ,3857)')).spatial).toEqual({
      subtype: 'POLYGON',
      srid: 3857,
      dimensions: 'XYZ',
      geodetic: false,
    })
    expect((await engine.types.describe(s, dbRef, 'geometry')).spatial).toEqual({
      subtype: 'GEOMETRY',
      srid: 0,
      dimensions: 'XY',
      geodetic: false,
    })
  })

  it('shows rasters and topology elements without an editor, and says why', async () => {
    await admin(
      DB,
      `CREATE EXTENSION postgis_raster;
       CREATE EXTENSION postgis_topology;
       CREATE TABLE grids (id integer PRIMARY KEY, r raster, tg topology.topogeometry, g geometry);
       INSERT INTO grids (id, r) VALUES (1, ST_MakeEmptyRaster(2, 2, 0, 0, 1));`,
    )
    // a new type in the database: the session reads the catalogue again
    s.release()
    s = await connector.open(request(dbScope(DB)))
    const page = await data.browse(s, {
      container: tbl('grids'),
      filter: null,
      sort: [],
      page: { offset: 0, limit: 10 },
    })
    const cols = new Map(page.columns?.map((c) => [c.name, c]))
    expect(cols.get('r')?.readOnly).toMatch(/raster functions/)
    expect(cols.get('tg')?.readOnly).toMatch(/topology functions/)
    expect(cols.get('g')?.readOnly).toBeUndefined()
    const form = new Map((await data.insertForm(s, tbl('grids'))).fields.map((f) => [f.path[0], f]))
    expect(form.get('r')?.editable).toBe(false)
    expect(form.get('tg')?.editable).toBe(false)
    expect(form.get('g')?.editable).toBe(true)
    expect((await engine.types.describe(s, dbRef, 'raster')).readOnly).toMatch(/raster functions/)
    expect((await engine.types.describe(s, dbRef, 'geometry')).readOnly).toBeUndefined()
    // the result of a statement says the same
    const result = await collect(s.execute(sql('SELECT r, tg FROM grids')))
    const columns = result.find((x) => x.kind === 'columns')
    expect(columns?.kind === 'columns' && columns.columns.map((c) => c.readOnly !== undefined)).toEqual([
      true,
      true,
    ])
  })

  it('exports GeoJSON in WGS 84, and writes values without a reference system as stored, with a warning', async () => {
    await admin(
      DB,
      `CREATE TABLE export_shapes (id integer PRIMARY KEY, label text, g geometry, extra jsonb);
       INSERT INTO export_shapes VALUES
         (1, 'merc', 'SRID=3857;POINT(111319.49079327357 0)', '{"a":"line\\nbreak"}'),
         (2, 'plain', 'POINT(10 20)', NULL),
         (3, 'ring', 'SRID=4326;POLYGON((0 0,0 1,1 1,1 0,0 0))', NULL),
         (4, 'arc', 'SRID=4326;CIRCULARSTRING(0 0,1 1,2 0)', NULL),
         (5, 'none', NULL, NULL),
         (6, 'odd', 'SRID=999999;POINT(1 2)', NULL);`,
    )
    const port = engine.feature('nativeDump')
    expect(port?.bulkFormats?.(s).find((f) => f.id === 'geojson')).toMatchObject({
      exportOnly: true,
      needs: 'types.spatial',
      extension: 'geojson',
      mimeType: 'application/geo+json',
    })
    const run = async (source: BulkExportRequest['source'], options = {}) => {
      const dedicated = await connector.open(request(dbScope(DB)))
      const pieces: string[] = []
      const decoder = new TextDecoder()
      try {
        await port?.bulkExport?.(
          dedicated,
          { source, format: 'geojson', options },
          {
            write: async (c) => void pieces.push(typeof c === 'string' ? c : decoder.decode(c)),
          },
        )
      } finally {
        dedicated.release()
      }
      return JSON.parse(pieces.join('')) as {
        type: string
        features: {
          type: string
          geometry: { type: string; coordinates: unknown } | null
          properties: Record<string, unknown>
        }[]
        warnings?: string[]
      }
    }
    const file = await run({ container: tbl('export_shapes') })
    expect(file.type).toBe('FeatureCollection')
    const byId = new Map(file.features.map((f) => [f.properties.id, f]))
    expect(file.features).toHaveLength(6)
    const merc = byId.get(1)
    expect(merc?.geometry?.type).toBe('Point')
    const [lon, lat] = merc?.geometry?.coordinates as number[]
    expect(lon).toBeCloseTo(1, 6)
    expect(lat).toBeCloseTo(0, 6)
    expect(merc?.properties).toEqual({ id: 1, label: 'merc', extra: { a: 'line\nbreak' } })
    expect(byId.get(2)?.geometry).toEqual({ type: 'Point', coordinates: [10, 20] })
    // RFC 7946: an exterior ring counterclockwise
    expect(byId.get(3)?.geometry?.coordinates).toEqual([
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
        [0, 0],
      ],
    ])
    expect(byId.get(4)?.geometry?.type).toBe('LineString')
    expect(byId.get(5)?.geometry).toBeNull()
    expect(byId.get(6)?.geometry).toEqual({ type: 'Point', coordinates: [1, 2] })
    expect(file.warnings).toHaveLength(2)
    expect(file.warnings?.[0]).toMatch(/^1 geometry has no reference system \(SRID 0\)/)
    expect(file.warnings?.[1]).toMatch(/^1 geometry is in a reference system PostGIS does not know/)
    // the stored values did not change
    expect(await truth('SELECT ST_SRID(g) FROM export_shapes WHERE id = 1')).toEqual([['3857']])

    // a query, the geometry named, a geography; an empty result is an empty collection
    const q = await run(
      { query: sql("SELECT name, spot, at FROM places WHERE name <> 'Nowhere' ORDER BY id") },
      { geometry: 'spot' },
    )
    expect(q.features.map((f) => f.properties)).toEqual([
      expect.objectContaining({ name: 'Greenwich' }),
      expect.objectContaining({ name: 'Paris' }),
      expect.objectContaining({ name: 'Sydney' }),
    ])
    expect(q.features[1]?.geometry).toEqual({ type: 'Point', coordinates: [2.35, 48.85] })
    expect(q.warnings).toBeUndefined()
    expect((await run({ query: sql('SELECT at FROM places WHERE false') })).features).toEqual([])
    await expect(run({ container: tbl('export_shapes') }, { geometry: 'label' })).rejects.toThrow(
      /not a geometry/,
    )
    await expect(run({ query: sql('SELECT 1 AS n') })).rejects.toThrow(/needs a geometry/)
    await expect(run({ query: sql('DELETE FROM places RETURNING at') })).rejects.toThrow(/reads/)
    // an import does not take it
    await expect(
      port?.bulkImport?.(s, (async function* () {})(), {
        container: tbl('export_shapes'),
        format: 'geojson',
      }) ?? Promise.reject(new Error('no import')),
    ).rejects.toThrow(/no format/)
  })

  it('reads a declaration without a connection', () => {
    expect(spatialFactsOf('geometry(MultiPolygonZM,25832)')).toEqual({
      subtype: 'MULTIPOLYGON',
      srid: 25832,
      dimensions: 'XYZM',
      geodetic: false,
    })
    expect(spatialFactsOf('geometry(PointM)')).toMatchObject({ subtype: 'POINT', dimensions: 'XYM', srid: 0 })
    expect(spatialFactsOf('geometry(GeometryCollection,4326)')).toMatchObject({
      subtype: 'GEOMETRYCOLLECTION',
      dimensions: 'XY',
    })
    expect(spatialFactsOf('postgis.geography')).toEqual({
      subtype: 'GEOMETRY',
      srid: 4326,
      dimensions: 'XY',
      geodetic: true,
    })
    expect(spatialFactsOf('"my schema".geometry(Point,4326)')).toMatchObject({ subtype: 'POINT' })
    expect(spatialFactsOf('integer')).toBeNull()
    expect(spatialFactsOf('geometry_dump')).toBeNull()
  })

  it('offers the spatial declarations in the type list', async () => {
    const groups = await engine.types.list(s, dbRef)
    const spatial = groups.find((g) => g.label === 'Spatial (PostGIS)')
    expect(spatial?.types.map((t) => t.nativeType)).toContain('geometry(Point,4326)')
    expect(spatial?.types.map((t) => t.nativeType)).toContain('geography')
    const other = await connector.open(request(dbScope(PLAIN_DB)))
    try {
      expect(
        (await engine.types.list(other, ref(1, ['database', PLAIN_DB]))).map((g) => g.label),
      ).not.toContain('Spatial (PostGIS)')
    } finally {
      other.release()
    }
  })

  it('writes text, reads the stored bytes, and writes those bytes back unchanged', async () => {
    const res = await data.apply(s, {
      container: tbl('shapes'),
      changes: SHAPES.map(([id, input]) => ({
        op: 'insert' as const,
        values: [set('id', String(id)), set('g', input)],
      })),
    })
    expect(res.results.map((r) => r.error)).toEqual(SHAPES.map(() => undefined))
    const page = await data.browse(s, {
      container: tbl('shapes'),
      filter: null,
      sort: [{ field: ['id'], dir: 'asc' }],
      page: { offset: 0, limit: 100 },
    })
    const cells = page.records.map((r) => (r.values as Cell[])[1] as string)
    // a cell is the server's own text of the value: hexadecimal EWKB, nothing rounded
    for (const cell of cells) expect(cell).toMatch(/^[0-9A-F]+$/)
    const stored = await truth("SELECT ST_AsEWKT(g, 17), encode(ST_AsEWKB(g), 'hex') FROM shapes ORDER BY id")
    expect(stored.map((r) => r[0])).toEqual(SHAPES.map(([, , ewkt]) => ewkt))
    // the cell written back gives the same bytes: a copy of the table through cells loses nothing
    const copy = await data.apply(s, {
      container: tbl('shapes'),
      changes: cells.map((cell, i) => ({
        op: 'insert' as const,
        values: [set('id', String(100 + i)), set('g', cell)],
      })),
    })
    expect(copy.results.map((r) => r.error)).toEqual(cells.map(() => undefined))
    const again = await truth("SELECT encode(ST_AsEWKB(g), 'hex') FROM shapes WHERE id >= 100 ORDER BY id")
    expect(again.map((r) => r[0])).toEqual(stored.map((r) => r[1]))
    await admin(DB, 'DELETE FROM shapes WHERE id >= 100')
  })

  it('keeps a geography and refuses a value that does not fit the declaration', async () => {
    const insert = async (...values: ReturnType<typeof set>[]) =>
      (await data.apply(s, { container: tbl('places'), changes: [{ op: 'insert', values }] })).results[0]
    const ok = await insert(
      set('id', '10'),
      set('spot', 'SRID=4326;POINT(10 20)'),
      set('at', 'SRID=4326;POINT(10 20)'),
    )
    expect(ok?.error).toBeUndefined()
    // a line in a column of points, and a point in another reference system
    const line = await insert(set('id', '11'), set('at', 'SRID=4326;LINESTRING(0 0,1 1)'))
    expect(line?.error?.message).toMatch(/Geometry type \(LineString\) does not match column type \(Point\)/)
    const other = await insert(set('id', '12'), set('at', 'SRID=3857;POINT(1 2)'))
    expect(other?.error?.message).toMatch(/SRID \(3857\) does not match column SRID \(4326\)/)
    expect(await truth('SELECT ST_AsEWKT(spot::geometry) FROM places WHERE id = 10')).toEqual([
      ['SRID=4326;POINT(10 20)'],
    ])
    await admin(DB, 'DELETE FROM places WHERE id >= 10')
  })

  it('prepares values for a map without touching what is stored', async () => {
    const page = await data.browse(s, {
      container: tbl('shapes'),
      filter: null,
      sort: [{ field: ['id'], dir: 'asc' }],
      page: { offset: 0, limit: 100 },
    })
    const cells = page.records.map((r) => (r.values as Cell[])[1] as string)
    const before = await truth(
      "SELECT md5(string_agg(encode(ST_AsEWKB(g), 'hex'), ',' ORDER BY id)) FROM shapes",
    )
    const items = await engine.feature('spatial')?.display(s, dbRef, [...cells, null])
    const by = (id: number) => items?.[SHAPES.findIndex(([i]) => i === id)]
    expect(by(1)).toEqual({ wkt: 'POINT(1.5 -2.25)', srid: 4326, storedSrid: 4326, type: 'POINT', notes: [] })
    expect(by(2)).toMatchObject({ wkt: 'POINT(1 2)', notes: ['dimensions-dropped'] })
    expect(by(3)).toMatchObject({ wkt: 'POINT(1 2)', type: 'POINTM', notes: ['dimensions-dropped'] })
    expect(by(4)).toMatchObject({ wkt: 'POINT(1 2)', notes: ['dimensions-dropped'] })
    expect(by(5)).toMatchObject({ wkt: null, type: 'POLYGON', notes: [] })
    expect(by(6)?.wkt).toMatch(/^GEOMETRYCOLLECTION\(POINT\(1 2\),LINESTRING\(0 0,1 1\),POLYGON\(/)
    expect(by(7)?.notes).toEqual(['curves-approximated'])
    expect(by(7)?.wkt).toMatch(/^LINESTRING\(0 0,/)
    // the British National Grid, drawn in WGS 84: central London
    expect(by(8)).toMatchObject({ srid: 4326, storedSrid: 27700, notes: ['reprojected'] })
    const [lon, lat] = (/POINT\(([-\d.]+) ([-\d.]+)\)/.exec(by(8)?.wkt ?? '') ?? []).slice(1).map(Number)
    expect(lon).toBeCloseTo(-0.127, 2)
    expect(lat).toBeCloseTo(51.503, 2)
    expect(by(9)).toMatchObject({ srid: 0, storedSrid: 0, notes: [] })
    expect(by(10)).toMatchObject({ wkt: null, type: 'TIN', notes: ['not-drawable'] })
    expect(by(11)).toMatchObject({ wkt: 'POINT(1 2)', srid: 999999, notes: ['unknown-srid'] })
    expect(items?.at(-1)).toEqual({ wkt: null, srid: 0, storedSrid: 0, type: null, notes: [] })
    expect(
      await truth("SELECT md5(string_agg(encode(ST_AsEWKB(g), 'hex'), ',' ORDER BY id)) FROM shapes"),
    ).toEqual(before)
  })

  it('takes the value of a statement with hostile text as a value', async () => {
    await expect(
      engine.feature('spatial')?.display(s, dbRef, ["POINT(1 2)'); DROP TABLE shapes; --", 'x"},{"y']),
    ).rejects.toThrow()
    expect(await truth('SELECT count(*) FROM shapes')).toEqual([[String(SHAPES.length)]])
    expect(await engine.feature('spatial')?.display(s, dbRef, [])).toEqual([])
    await expect(engine.feature('spatial')?.display(s, dbRef, new Array(2001).fill(null))).rejects.toThrow(
      /At most/,
    )
  })

  const idsOf = async (filter: Filter, table = 'places') => {
    const page = await data.browse(s, {
      container: tbl(table),
      filter,
      sort: [{ field: ['id'], dir: 'asc' }],
      page: { offset: 0, limit: 100 },
    })
    return page.records.map((r) => (r.values as Cell[])[0])
  }
  const EUROPE = 'SRID=4326;POLYGON((-10 35,30 35,30 60,-10 60,-10 35))'

  it('filters by position, with the shape and the distance as parameters', async () => {
    expect(await idsOf({ field: ['at'], op: 'stWithin', value: EUROPE })).toEqual(['1', '2'])
    expect(await idsOf({ field: ['at'], op: 'stIntersects', value: EUROPE })).toEqual(['1', '2'])
    expect(
      await idsOf({ field: ['at'], op: 'stBbox', value: 'SRID=4326;LINESTRING(150 -40,152 -30)' }),
    ).toEqual(['3'])
    // degrees for a geometry, metres for a geography
    expect(await idsOf({ field: ['at'], op: 'stDWithin', values: ['SRID=4326;POINT(0 51)', '1'] })).toEqual([
      '1',
    ])
    expect(
      await idsOf({ field: ['spot'], op: 'stDWithin', values: ['SRID=4326;POINT(2.35 48.85)', '400000'] }),
    ).toEqual(['1', '2'])
    expect(await idsOf({ field: ['spot'], op: 'stIntersects', value: EUROPE })).toEqual(['1', '2'])
    expect(await idsOf({ not: { field: ['at'], op: 'stWithin', value: EUROPE } })).toEqual(['3'])
    expect(await idsOf({ field: ['at'], op: 'isNull' })).toEqual(['4'])
    // values of several reference systems in one column: the server's refusal comes through as it is
    await expect(
      idsOf({ field: ['g'], op: 'stContains', value: 'SRID=4326;POINT(3 3)' }, 'shapes'),
    ).rejects.toThrow(/mixed SRID/)
  })

  it('refuses a test the type does not declare, and a shape that is not one', async () => {
    await expect(idsOf({ field: ['spot'], op: 'stWithin', value: EUROPE })).rejects.toThrow(/does not apply/)
    await expect(idsOf({ field: ['name'], op: 'stIntersects', value: EUROPE })).rejects.toThrow(
      /does not apply/,
    )
    await expect(idsOf({ field: ['at'], op: 'eq', value: EUROPE })).rejects.toThrow(/does not apply/)
    await expect(idsOf({ field: ['at'], op: 'stDWithin', value: EUROPE })).rejects.toThrow(
      /list of values|geometry and a distance/,
    )
    await expect(idsOf({ field: ['at'], op: 'stWithin', value: "POINT(1 2)') OR TRUE --" })).rejects.toThrow()
    await expect(
      idsOf({ field: ['at'], op: 'stDWithin', values: [EUROPE, '1; DROP TABLE places'] }),
    ).rejects.toThrow()
    expect(await truth('SELECT count(*) FROM places')).toEqual([['4']])
  })
})
