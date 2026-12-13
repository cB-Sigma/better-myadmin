import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connect } from '../../../../tests/pg/support/client.ts'
import {
  createDatabase,
  databaseName,
  dropCreatedDatabases,
  dropDatabase,
} from '../../../../tests/pg/support/database.ts'
import { type Json, type PgApp, admin, pgApp } from './support.ts'

/**
 * Copies over the engine-neutral API on a PostgreSQL server: a table with its records, its
 * structure only or its records only, into another schema or database; a database by TEMPLATE,
 * and through the dump when the source is in use or only its structure is wanted.
 */

let db: string
let other: string
let t: PgApp
let plain: PgApp
let dbPath: string
const made: string[] = []

const tableRef = (name: string, schema = 'public', database = db) => [
  { kind: 'database', name: database },
  { kind: 'schema', name: schema },
  { kind: 'table', name },
]
const errorOf = (r: { json: Json }) => r.json.error as Json
const one = async (text: string, database = db) => (await admin(text, undefined, database))[0]?.[0] ?? null

beforeAll(async () => {
  db = await createDatabase('copy')
  other = await createDatabase('copy_other')
  dbPath = `/api/servers/1/databases/${db}`
  for (const statement of [
    'CREATE SCHEMA archive',
    'CREATE TABLE public.parent (id integer PRIMARY KEY)',
    'INSERT INTO public.parent VALUES (1), (2)',
    `CREATE TABLE public.src (
       id serial PRIMARY KEY,
       code integer GENERATED ALWAYS AS IDENTITY UNIQUE,
       parent_id integer REFERENCES public.parent (id) ON DELETE CASCADE,
       up integer REFERENCES public.src (id),
       name text NOT NULL CHECK (name <> ''),
       twice integer GENERATED ALWAYS AS (id * 2) STORED
     )`,
    "COMMENT ON TABLE public.src IS 'the source'",
    "COMMENT ON COLUMN public.src.name IS 'a name'",
    'CREATE INDEX src_name ON public.src (name)',
    "INSERT INTO public.src (parent_id, up, name) VALUES (1, NULL, 'one'), (2, 1, 'two'), (NULL, 2, 'three')",
    'GRANT SELECT ON public.src TO bma_plain',
  ]) {
    await admin(statement, undefined, db)
  }
  await admin('CREATE TABLE public.lonely (id integer PRIMARY KEY, note text)', undefined, other)
  t = pgApp()
  expect((await t.loginAs('super')).status).toBe(200)
  plain = pgApp()
  expect((await plain.loginAs('plain')).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await plain?.close()
  for (const name of made) await dropDatabase(name)
  await dropCreatedDatabases()
})

describe('the copy of a table', () => {
  it('describes its switches and the contents it takes', async () => {
    const r = await t.post(`${dbPath}/objects/copy/options`, { ref: tableRef('src') })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect((r.json.options as Json[]).map((o) => o.name)).toEqual([
      'dropTarget',
      'ownSequences',
      'foreignKeys',
      'privileges',
    ])
    expect(r.json.contents).toEqual(['structure_and_data', 'structure', 'data'])
  })

  it('previews the statements and runs none of them', async () => {
    const r = await t.post(`${dbPath}/objects/copy/preview`, {
      source: tableRef('src'),
      target: tableRef('src_preview'),
      content: 'structure_and_data',
    })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json.byDump).toBe(false)
    const texts = (r.json.statements as Json[]).map((s) => s.text as string)
    expect(texts[0]).toBe('CREATE TABLE "public"."src_preview" (LIKE "public"."src" INCLUDING ALL)')
    expect(texts).toContain(`COMMENT ON TABLE "public"."src_preview" IS 'the source'`)
    expect(texts.some((x) => x.startsWith('INSERT INTO "public"."src_preview"'))).toBe(true)
    expect(await one("SELECT to_regclass('public.src_preview')::text")).toBeNull()
  })

  it('copies the structure and the records into another schema, with sequences and keys of its own', async () => {
    const r = await t.post(`${dbPath}/objects/copy`, {
      source: tableRef('src'),
      target: tableRef('src_copy', 'archive'),
      content: 'structure_and_data',
    })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(await one("SELECT string_agg(id || name || twice, ',' ORDER BY id) FROM archive.src_copy")).toBe(
      '1one2,2two4,3three6',
    )
    expect(await one("SELECT obj_description('archive.src_copy'::regclass, 'pg_class')")).toBe('the source')
    expect(await one("SELECT col_description('archive.src_copy'::regclass, 5)")).toBe('a name')
    // the serial column draws from a sequence of its own, which goes on after the copied records
    expect(await one("SELECT pg_get_serial_sequence('archive.src_copy', 'id')")).toBe(
      'archive.src_copy_id_seq',
    )
    await admin("INSERT INTO archive.src_copy (name) VALUES ('four')", undefined, db)
    expect(await one("SELECT id || ',' || code FROM archive.src_copy WHERE name = 'four'")).toBe('4,4')
    expect(await one('SELECT last_value::text FROM public.src_id_seq')).toBe('3')
    // the reference to itself points to the copy, the other one to the same table as before
    const keys = await admin(
      `SELECT conname, confrelid::regclass::text FROM pg_constraint
        WHERE conrelid = 'archive.src_copy'::regclass AND contype = 'f' ORDER BY 1`,
      undefined,
      db,
    )
    expect(keys).toEqual([
      ['src_parent_id_fkey', 'parent'],
      ['src_up_fkey', 'archive.src_copy'],
    ])
    expect(
      await one(
        "SELECT count(*)::text FROM pg_indexes WHERE schemaname = 'archive' AND tablename = 'src_copy'",
      ),
    ).toBe('3')
    // privileges only when asked
    expect(await one("SELECT has_table_privilege('bma_plain', 'archive.src_copy', 'SELECT')::text")).toBe(
      'false',
    )
  })

  it('copies the structure alone, and then the records into the table that is there', async () => {
    const shape = await t.post(`${dbPath}/objects/copy`, {
      source: tableRef('src'),
      target: tableRef('src_shape'),
      content: 'structure',
      options: { foreignKeys: 'false', ownSequences: 'false', privileges: 'true' },
    })
    expect(shape.status, JSON.stringify(shape.json)).toBe(200)
    expect(await one('SELECT count(*)::text FROM public.src_shape')).toBe('0')
    expect(
      await one(
        "SELECT count(*)::text FROM pg_constraint WHERE conrelid = 'public.src_shape'::regclass AND contype = 'f'",
      ),
    ).toBe('0')
    expect(await one("SELECT has_table_privilege('bma_plain', 'public.src_shape', 'SELECT')::text")).toBe(
      'true',
    )
    // without a sequence of its own the copy draws from the source's
    expect(await one("SELECT pg_get_serial_sequence('public.src_shape', 'id')")).toBeNull()
    const data = await t.post(`${dbPath}/objects/copy`, {
      source: tableRef('src'),
      target: tableRef('src_shape'),
      content: 'data',
    })
    expect(data.status, JSON.stringify(data.json)).toBe(200)
    expect(await one('SELECT count(*)::text FROM public.src_shape')).toBe('3')
  })

  it('refuses a copy onto a table that is there, unless asked to drop it first', async () => {
    const taken = await t.post(`${dbPath}/objects/copy`, {
      source: tableRef('src'),
      target: tableRef('parent'),
      content: 'structure',
      options: { foreignKeys: 'false' },
    })
    expect(taken.status).toBe(409)
    expect(errorOf(taken)).toMatchObject({ code: 'ENGINE_ERROR', kind: 'conflict', sqlstate: '42P07' })
    expect(await one('SELECT count(*)::text FROM public.parent')).toBe('2')
    const replaced = await t.post(`${dbPath}/objects/copy`, {
      source: tableRef('src'),
      target: tableRef('src_preview'),
      content: 'structure',
      options: { dropTarget: 'true' },
    })
    expect(replaced.status, JSON.stringify(replaced.json)).toBe(200)
  })

  it('leaves nothing behind when a statement of the copy fails', async () => {
    // a records-only copy into a table whose CHECK refuses them
    await admin("CREATE TABLE public.strict (id integer, name text CHECK (name = 'one'))", undefined, db)
    const r = await t.post(`${dbPath}/objects/copy`, {
      source: tableRef('src'),
      target: tableRef('strict'),
      content: 'data',
    })
    expect(r.status).toBe(400)
    expect(errorOf(r)).toMatchObject({ code: 'ENGINE_ERROR', kind: 'constraint' })
    expect(await one('SELECT count(*)::text FROM public.strict')).toBe('0')
  })

  it("refuses a role that may not create in the schema, as the server's permission error", async () => {
    const r = await plain.post(`${dbPath}/objects/copy`, {
      source: tableRef('src'),
      target: tableRef('src_mine'),
      content: 'structure_and_data',
    })
    expect(r.status).toBe(403)
    expect(errorOf(r)).toMatchObject({ code: 'ENGINE_ERROR', kind: 'permission' })
  })

  it('copies a table into another database through the dump, under the same schema and name', async () => {
    const preview = await t.post(`${dbPath}/objects/copy/preview`, {
      source: tableRef('parent'),
      target: tableRef('parent', 'public', other),
      content: 'structure_and_data',
    })
    expect(preview.status, JSON.stringify(preview.json)).toBe(200)
    expect(preview.json.byDump).toBe(true)
    const r = await t.post(`${dbPath}/objects/copy`, {
      source: tableRef('parent'),
      target: tableRef('parent', 'public', other),
      content: 'structure_and_data',
    })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(await one("SELECT string_agg(id::text, ',' ORDER BY id) FROM public.parent", other)).toBe('1,2')
    const renamed = await t.post(`${dbPath}/objects/copy`, {
      source: tableRef('parent'),
      target: tableRef('elsewhere', 'public', other),
      content: 'structure_and_data',
    })
    expect(renamed.status).toBe(400)
  })
})

describe('the copy of a database', () => {
  const S = '/api/servers/1'
  const dbRef = (name: string) => [{ kind: 'database', name }]

  it('offers the copy of the structure only through the dump', async () => {
    const r = await t.post(`${S}/objects/copy/options`, { ref: dbRef(other) })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json.options).toEqual([])
    expect(r.json.contents).toEqual(['structure_and_data', 'structure'])
  })

  it('copies a database nobody uses by TEMPLATE', async () => {
    // a database the application never connected to
    const quiet = await createDatabase('copy_quiet')
    await admin('CREATE TABLE public.q (id integer)', undefined, quiet)
    await admin('INSERT INTO public.q VALUES (7)', undefined, quiet)
    const target = databaseName('copy_tpl')
    made.push(target)
    const r = await t.post(`${S}/objects/copy`, {
      source: dbRef(quiet),
      target: dbRef(target),
      content: 'structure_and_data',
    })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json.byDump).toBe(false)
    expect((r.json.statements as Json[])[0]?.text).toBe(`CREATE DATABASE "${target}" TEMPLATE "${quiet}"`)
    expect(await one('SELECT id::text FROM public.q', target)).toBe('7')
  })

  it('copies a database in use through the dump, and its structure only', async () => {
    // another client is connected to `db`: TEMPLATE refuses, the dump does it
    const holder = await connect({ database: db })
    const whole = databaseName('copy_busy')
    made.push(whole)
    const r = await t.post(`${S}/objects/copy`, {
      source: dbRef(db),
      target: dbRef(whole),
      content: 'structure_and_data',
    })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json.byDump).toBe(true)
    expect(await one('SELECT count(*)::text FROM public.src', whole)).toBe('3')
    expect(await one('SELECT count(*)::text FROM archive.src_copy', whole)).toBe('4')
    const shape = databaseName('copy_shape')
    made.push(shape)
    const s = await t.post(`${S}/objects/copy`, {
      source: dbRef(db),
      target: dbRef(shape),
      content: 'structure',
    })
    expect(s.status, JSON.stringify(s.json)).toBe(200)
    expect(await one('SELECT count(*)::text FROM public.src', shape)).toBe('0')
    await holder.end()
  })

  it('renames a database the application itself has connections to', async () => {
    const before = await createDatabase('copy_ren')
    await admin('CREATE TABLE public.r (id integer)', undefined, before)
    // a request in the database leaves a pooled connection to it
    const touched = await t.post(`/api/servers/1/databases/${before}/objects/copy/options`, {
      ref: tableRef('r', 'public', before),
    })
    expect(touched.status).toBe(200)
    const after = databaseName('copy_renamed')
    made.push(after)
    const props = await t.post(`${S}/objects/properties`, { ref: dbRef(before) })
    expect(props.status, JSON.stringify(props.json)).toBe(200)
    const r = await t.post(`${S}/objects/changes`, {
      ref: dbRef(before),
      before: props.json,
      after: { ...props.json, values: { ...props.json.values, name: after } },
    })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(await one('SELECT count(*)::text FROM public.r', after)).toBe('0')
    // and the renamed database is reached under its new name
    const again = await t.post(`/api/servers/1/databases/${after}/objects/copy/options`, {
      ref: tableRef('r', 'public', after),
    })
    expect(again.status).toBe(200)
  })

  it('refuses a copy onto a database that is there, and leaves it alone', async () => {
    const r = await t.post(`${S}/objects/copy`, {
      source: dbRef(db),
      target: dbRef(other),
      content: 'structure',
    })
    expect(r.status).toBe(409)
    expect(await one('SELECT count(*)::text FROM public.lonely', other)).toBe('0')
  })
})
