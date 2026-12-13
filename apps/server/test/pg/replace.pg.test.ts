import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { type PgApp, admin, pgApp } from './support.ts'

/**
 * Find and replace on PostgreSQL: a preview of the distinct values a replace changes, then the
 * replace itself, literally (LIKE wildcards and backslashes are characters) or by a regular
 * expression with PostgreSQL's back references.
 */
let db: string
let t: PgApp
let base: string

const cities = async () =>
  (await admin('SELECT id::text, city, code FROM public.places ORDER BY id', undefined, db)).map((r) =>
    r.slice(1),
  )

beforeAll(async () => {
  db = await createDatabase('replace')
  await admin(
    `CREATE TABLE public.places (id integer PRIMARY KEY, city varchar(40), code char(3), n integer)`,
    undefined,
    db,
  )
  await admin(
    `INSERT INTO public.places VALUES
       (1, 'Paris', 'PAR', 1), (2, 'Paris', 'PAR', 2), (3, 'Parisville', 'PVL', 3),
       (4, 'Lyon', 'LYS', 4), (5, '50% off\\_now', 'X_Y', 5), (6, NULL, NULL, 6)`,
    undefined,
    db,
  )
  base = `/api/servers/1/databases/${db}/schemas/public/tables/places`
  t = pgApp()
  expect((await t.loginAs('super')).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await dropCreatedDatabases()
})

describe('find and replace', () => {
  it('previews each distinct value that holds the text, what it becomes and how many records hold it', async () => {
    const r = await t.post(`${base}/replace/preview`, { field: ['city'], find: 'Paris', replaceWith: 'Rome' })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json.rows).toEqual([
      { original: 'Paris', replaced: 'Rome', count: 2 },
      { original: 'Parisville', replaced: 'Romeville', count: 1 },
    ])
    // the case counts, as phpMyAdmin's binary collation makes it
    expect((await t.post(`${base}/replace/preview`, { field: ['city'], find: 'paris' })).json.rows).toEqual(
      [],
    )
  })

  it('matches wildcards and backslashes as the characters they are', async () => {
    const pct = await t.post(`${base}/replace/preview`, {
      field: ['city'],
      find: '%',
      replaceWith: ' percent',
    })
    expect(pct.json.rows).toEqual([{ original: '50% off\\_now', replaced: '50 percent off\\_now', count: 1 }])
    const slash = await t.post(`${base}/replace/preview`, { field: ['city'], find: '\\_', replaceWith: ' ' })
    expect(slash.json.rows.map((x: { replaced: string }) => x.replaced)).toEqual(['50% off now'])
    expect((await t.post(`${base}/replace/preview`, { field: ['code'], find: '_' })).json.rows).toEqual([
      { original: 'X_Y', replaced: 'XY', count: 1 },
    ])
  })

  it('replaces by a regular expression with back references', async () => {
    const r = await t.post(`${base}/replace/preview`, {
      field: ['city'],
      find: '^(P)aris(.*)$',
      replaceWith: '\\1ARIS\\2',
      regex: true,
    })
    expect(r.json.rows).toEqual([
      { original: 'Paris', replaced: 'PARIS', count: 2 },
      { original: 'Parisville', replaced: 'PARISville', count: 1 },
    ])
    // a pattern the server cannot read is the user's error, not the server's
    const bad = await t.post(`${base}/replace/preview`, { field: ['city'], find: '(', regex: true })
    expect(bad.status).toBeGreaterThanOrEqual(400)
    expect(bad.status).toBeLessThan(500)
  })

  it('replaces in every record that holds the text, in one statement, and reports it', async () => {
    const r = await t.post(`${base}/replace`, { field: ['city'], find: 'Paris', replaceWith: 'Rome' })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json.affected).toBe(3)
    expect(r.json.executed).toHaveLength(1)
    expect(r.json.executed[0].text).toMatch(/^UPDATE "public"\."places" SET "city" = pg_catalog\.replace/)
    expect(await cities()).toEqual([
      ['Rome', 'PAR'],
      ['Rome', 'PAR'],
      ['Romeville', 'PVL'],
      ['Lyon', 'LYS'],
      ['50% off\\_now', 'X_Y'],
      [null, null],
    ])
    const regex = await t.post(`${base}/replace`, {
      field: ['code'],
      find: '^P(..)$',
      replaceWith: 'Q\\1',
      regex: true,
    })
    expect(regex.json.affected).toBe(3)
    expect((await cities()).map((c) => c[1]).slice(0, 3)).toEqual(['QAR', 'QAR', 'QVL'])
    expect((await t.post(`${base}/replace`, { field: ['city'], find: 'nowhere' })).json.affected).toBe(0)
  })

  it('refuses a field that does not hold text, one that is not there, and an empty search', async () => {
    const number = await t.post(`${base}/replace/preview`, { field: ['n'], find: '1' })
    expect(number.status).toBeGreaterThanOrEqual(400)
    expect(number.status).toBeLessThan(500)
    expect((await t.post(`${base}/replace/preview`, { field: ['nope'], find: 'x' })).status).toBe(404)
    expect((await t.post(`${base}/replace`, { field: ['city'], find: '' })).status).toBe(400)
    expect(
      await admin('SELECT count(*)::text FROM public.places WHERE n IS NOT NULL', undefined, db),
    ).toEqual([['6']])
  })
})
