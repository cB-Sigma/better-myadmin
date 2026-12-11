import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { type Json, type PgApp, admin, pgApp } from './support.ts'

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
})
