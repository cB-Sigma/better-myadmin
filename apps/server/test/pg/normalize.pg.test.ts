import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { type PgApp, admin, pgApp } from './support.ts'

/**
 * The normalization wizard on PostgreSQL: the partial dependencies of a composite key as the
 * records show them, and the 1NF, 2NF and 3NF steps, each all or nothing.
 */
let db: string
let t: PgApp
let base: string

const table = (name: string) => [
  { kind: 'database', name: db },
  { kind: 'schema', name: 'public' },
  { kind: 'table', name },
]
const columns = async (name: string) =>
  (
    await admin(
      `SELECT attname || ' ' || format_type(atttypid, atttypmod) FROM pg_attribute
        WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
      [`public.${name}`],
      db,
    )
  ).map((r) => r[0])
const rows = async (sql: string) => (await admin(sql, undefined, db)).map((r) => r.join('|'))

beforeAll(async () => {
  db = await createDatabase('normalize')
  for (const sql of [
    `CREATE TABLE public.lines (order_id integer, product_id integer, qty integer, product_name varchar(30),
       customer text, PRIMARY KEY (order_id, product_id))`,
    `INSERT INTO public.lines VALUES (1, 10, 2, 'pen', 'ann'), (1, 20, 1, 'ink', 'ann'), (2, 10, 5, 'pen', 'bob'),
       (3, 20, 1, 'ink', 'cy'), (3, 30, 4, 'pad', 'cy')`,
    `CREATE TABLE public.contacts (id integer PRIMARY KEY, name text, phone1 varchar(20), phone2 varchar(20),
       zip char(5), city text)`,
    `INSERT INTO public.contacts VALUES (1, 'ann', '111', '112', '75001', 'Paris'), (2, 'bob', '211', NULL, '69001', 'Lyon'),
       (3, 'cy', NULL, NULL, '75001', 'Paris')`,
  ])
    await admin(sql, undefined, db)
  base = `/api/servers/1/databases/${db}/objects/normalize`
  t = pgApp()
  expect((await t.loginAs('super')).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await dropCreatedDatabases()
})

describe('normalization', () => {
  it('reads the primary key and the fields a part of it decides', async () => {
    const facts = await t.post(`${base}/facts`, { ref: table('lines') })
    expect(facts.status, JSON.stringify(facts.json)).toBe(200)
    expect(facts.json.primaryKey).toEqual(['order_id', 'product_id'])
    const r = await t.post(`${base}/dependencies`, { ref: table('lines') })
    expect(r.json.dependencies).toEqual([
      { determinant: ['order_id'], dependents: ['customer'] },
      { determinant: ['product_id'], dependents: ['product_name'] },
    ])
    // a key of one field has no part
    expect((await t.post(`${base}/dependencies`, { ref: table('contacts') })).json.dependencies).toEqual([])
  })

  it('previews a step without running it', async () => {
    const r = await t.post(`${base}/preview`, {
      ref: table('lines'),
      step: { kind: 'split', key: ['product_id'], dependents: ['product_name'], target: 'products' },
    })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json.statements.map((s: { text: string }) => s.text)).toEqual([
      'CREATE TABLE "public"."products" AS SELECT DISTINCT "product_id", "product_name" FROM "public"."lines"',
      'ALTER TABLE "public"."products" ADD PRIMARY KEY ("product_id")',
      'ALTER TABLE "public"."lines" DROP COLUMN "product_name"',
    ])
    expect(await admin("SELECT to_regclass('public.products')::text", undefined, db)).toEqual([[null]])
  })

  it('2NF: moves the fields a part of the key decides to a table keyed by that part', async () => {
    const r = await t.post(base, {
      ref: table('lines'),
      step: { kind: 'split', key: ['product_id'], dependents: ['product_name'], target: 'products' },
    })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(await columns('products')).toEqual(['product_id integer', 'product_name character varying(30)'])
    expect(await rows('SELECT product_id, product_name FROM public.products ORDER BY 1')).toEqual([
      '10|pen',
      '20|ink',
      '30|pad',
    ])
    expect(await columns('lines')).not.toContain('product_name character varying(30)')
    expect((await t.post(`${base}/facts`, { ref: table('products') })).json.primaryKey).toEqual([
      'product_id',
    ])
  })

  it('refuses a step whose key does not key the records, and changes nothing', async () => {
    const r = await t.post(base, {
      ref: table('lines'),
      step: { kind: 'split', key: ['customer'], dependents: ['qty'], target: 'by_customer' },
    })
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(r.status).toBeLessThan(500)
    expect(await admin("SELECT to_regclass('public.by_customer')::text", undefined, db)).toEqual([[null]])
    expect(await columns('lines')).toContain('qty integer')
    // a field that is not there
    const missing = await t.post(`${base}/preview`, {
      ref: table('lines'),
      step: { kind: 'split', key: ['nope'], dependents: ['qty'], target: 'x' },
    })
    expect(missing.status).toBe(404)
  })

  it('1NF: moves a repeating group to records of its own, one per value', async () => {
    const r = await t.post(base, {
      ref: table('contacts'),
      step: {
        kind: 'move-group',
        key: ['id'],
        group: ['phone1', 'phone2'],
        target: 'phones',
        field: 'phone',
      },
    })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(await columns('phones')).toEqual(['id integer', 'phone character varying(20)'])
    expect(await rows('SELECT id, phone FROM public.phones ORDER BY 1, 2')).toEqual([
      '1|111',
      '1|112',
      '2|211',
    ])
    expect(await columns('contacts')).toEqual(['id integer', 'name text', 'zip character(5)', 'city text'])
  })

  it('3NF: moves the fields another field decides to a table keyed by it', async () => {
    const r = await t.post(base, {
      ref: table('contacts'),
      step: { kind: 'split', key: ['zip'], dependents: ['city'], target: 'zips' },
    })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(await rows('SELECT zip, city FROM public.zips ORDER BY 1')).toEqual(['69001|Lyon', '75001|Paris'])
    expect(await columns('contacts')).toEqual(['id integer', 'name text', 'zip character(5)'])
  })
})
