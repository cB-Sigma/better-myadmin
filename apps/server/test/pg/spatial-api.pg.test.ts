import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { type Json, type PgApp, admin, pgApp, q } from './support.ts'

/**
 * Spatial values prepared for a map, over HTTP (POST databases/:db/spatial/display): needs a
 * server that has PostGIS to install (the `postgis` service of docker/dev.compose.yml, port 5420).
 * On a server without it the file is skipped as a whole.
 */
const HAS_POSTGIS =
  (await admin("SELECT 1 FROM pg_catalog.pg_available_extensions WHERE name = 'postgis'").catch(() => []))
    .length === 1

let gis: string
let plainDb: string
let t: PgApp

const display = (db: string, values: unknown) =>
  t.post(`/api/servers/1/databases/${db}/spatial/display`, { values })

/** A value as a result cell carries it: the hexadecimal text of its EWKB. */
const hex = async (ewkt: string): Promise<string> =>
  (await admin('SELECT $1::geometry::text', [ewkt], gis))[0]?.[0] as string

describe.skipIf(!HAS_POSTGIS)('spatial display', () => {
  beforeAll(async () => {
    gis = await createDatabase('spatial_api')
    plainDb = await createDatabase('spatial_api_plain')
    await admin('CREATE EXTENSION postgis', undefined, gis)
    for (const statement of [
      'CREATE TABLE public.sites (id integer PRIMARY KEY, name text, at geometry(Point,3857))',
      "INSERT INTO public.sites VALUES (1, 'a', 'SRID=3857;POINT(0 0)'), (2, 'b', NULL)",
    ]) {
      await admin(statement, undefined, gis)
    }
    t = pgApp()
    expect((await t.loginAs('super')).status).toBe(200)
  })
  afterAll(async () => {
    await t?.close()
    await dropCreatedDatabases()
  })

  it('answers each value in order, in a reference system a map draws', async () => {
    const values = [
      await hex('SRID=4326;POINT(1.5 2.5)'),
      null,
      await hex('SRID=3857;POINT(0 0)'),
      await hex('POINT(10 20)'),
      await hex('SRID=4326;POINT Z (1 2 3)'),
    ]
    const r = await display(gis, values)
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    const items = r.json.items as Json[]
    expect(items).toHaveLength(5)
    expect(items[0]).toMatchObject({ wkt: 'POINT(1.5 2.5)', srid: 4326, storedSrid: 4326, type: 'POINT' })
    expect(items[1]).toMatchObject({ wkt: null })
    expect(items[2]).toMatchObject({ storedSrid: 3857 })
    expect([4326, 3857]).toContain(items[2]?.srid)
    expect(items[3]).toMatchObject({ srid: 0, storedSrid: 0, wkt: 'POINT(10 20)' })
    // a third coordinate is left out for the map, and the answer says so
    expect(items[4]?.wkt).toBe('POINT(1 2)')
    expect((items[4]?.notes as string[]).length).toBeGreaterThan(0)
  })

  it('takes hostile text as a value, not as SQL', async () => {
    const r = await display(gis, ["0101000000'); DROP TABLE spatial_ref_sys; --"])
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(await admin('SELECT count(*) > 0 FROM spatial_ref_sys', undefined, gis)).toEqual([['t']])
  })

  it('refuses a request that is not a list of values, or too long a list', async () => {
    expect((await display(gis, 'POINT(1 2)')).status).toBe(400)
    expect((await display(gis, [1, 2])).status).toBe(400)
    expect(
      (
        await display(
          gis,
          Array.from({ length: 2001 }, () => null),
        )
      ).status,
    ).toBe(400)
  })

  it('is refused in a database without PostGIS', async () => {
    const r = await display(plainDb, [await hex('SRID=4326;POINT(1 2)')])
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(r.status).toBeLessThan(500)
    expect(JSON.stringify(r.json)).toMatch(/spatial|PostGIS/i)
  })

  it('exports GeoJSON where the database has PostGIS, and only there', async () => {
    const options = await t.get(`/api/servers/1/databases/${gis}/transfer/options`)
    // the engine's formats first; the formats the server writes from the rows follow
    expect((options.json.bulk as Json[]).map((f) => f.id).slice(0, 3)).toEqual(['csv', 'text', 'geojson'])
    expect((options.json.resultFormats as string[]).slice(0, 4)).toEqual(['csv', 'text', 'geojson', 'json'])
    const plainOptions = await t.get(`/api/servers/1/databases/${plainDb}/transfer/options`)
    expect((plainOptions.json.bulk as Json[]).map((f) => f.id)).not.toContain('geojson')
    const sites = [
      { kind: 'database', name: gis },
      { kind: 'schema', name: 'public' },
      { kind: 'table', name: 'sites' },
    ]
    const ticket = await t.post(`/api/servers/1/databases/${gis}/export`, {
      kind: 'bulk',
      source: { container: sites },
      format: 'geojson',
      compression: 'none',
    })
    expect(ticket.status, JSON.stringify(ticket.json)).toBe(200)
    expect(ticket.json.mimeType).toBe('application/geo+json')
    expect(ticket.json.filename).toMatch(/\.geojson$/)
    const file = await t.get(`/api/servers/1/transfer/download/${ticket.json.id}`)
    expect(file.status).toBe(200)
    expect(file.json).toEqual({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [0, 0] },
          properties: { id: 1, name: 'a' },
        },
        { type: 'Feature', geometry: null, properties: { id: 2, name: 'b' } },
      ],
    })
    // not where the database has no PostGIS, and never as an import
    const plainTicket = await t.post(`/api/servers/1/databases/${plainDb}/export`, {
      kind: 'bulk',
      source: { query: { language: 'sql:postgresql', text: 'SELECT 1' } },
      format: 'geojson',
      compression: 'none',
    })
    expect(plainTicket.status).toBe(400)
    const imported = await t.req(
      'POST',
      `/api/servers/1/databases/${gis}/schemas/public/tables/sites/import${q({ format: 'geojson' })}`,
      new TextEncoder().encode('{"type":"FeatureCollection","features":[]}'),
    )
    expect(imported.status).toBe(400)
    expect(await admin('SELECT count(*) FROM public.sites', undefined, gis)).toEqual([['2']])
  })
})
