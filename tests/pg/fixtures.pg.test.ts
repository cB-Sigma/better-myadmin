import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connect, rawQuery } from './support/client.ts'
import {
  KITCHEN_SINK,
  PAGILA,
  type Template,
  createDatabase,
  createFromTemplate,
  dropCreatedDatabases,
} from './support/database.ts'
import { pgDump, psql } from './support/docker.ts'
import { firstDifference, pgDumpSchema } from './support/dump.ts'
import { pgTarget } from './support/target.ts'

// The fixtures load on the selected major, and the O1 harness holds on pg_dump's own output: a
// database restored from its dump has the same normalised schema dump. When the engine writes the
// DDL instead of pg_dump, the comparison is the same one.
const major = pgTarget().major

afterAll(async () => {
  await dropCreatedDatabases()
})

/** Counts per object kind: what the fixture has to offer the phases that read it. */
const CENSUS = `
  SELECT kind, count(*)::text FROM (
    SELECT CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table' WHEN 'v' THEN 'view'
                          WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence' WHEN 'f' THEN 'foreign table'
                          WHEN 'i' THEN 'index' WHEN 'I' THEN 'partitioned index' WHEN 'c' THEN 'composite type' END AS kind
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype = 'e')
    UNION ALL SELECT 'constraint ' || contype::text FROM pg_constraint WHERE connamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace) AND conislocal
    UNION ALL SELECT 'trigger' FROM pg_trigger WHERE NOT tgisinternal
    UNION ALL SELECT 'policy' FROM pg_policy
    UNION ALL SELECT 'rule' FROM pg_rewrite WHERE rulename <> '_RETURN'
    UNION ALL SELECT 'extension' FROM pg_extension WHERE extname <> 'plpgsql'
    UNION ALL SELECT 'event trigger' FROM pg_event_trigger
    UNION ALL SELECT 'publication' FROM pg_publication
    UNION ALL SELECT 'foreign server' FROM pg_foreign_server
    UNION ALL SELECT 'statistics' FROM pg_statistic_ext
    UNION ALL SELECT 'default acl' FROM pg_default_acl
    UNION ALL SELECT CASE t.typtype WHEN 'e' THEN 'enum' WHEN 'd' THEN 'domain' WHEN 'r' THEN 'range' END
      FROM pg_type t WHERE t.typtype IN ('e', 'd', 'r') AND t.typnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = t.oid AND d.classid = 'pg_type'::regclass AND d.deptype = 'e')
    UNION ALL SELECT CASE p.prokind WHEN 'f' THEN 'function' WHEN 'p' THEN 'procedure' WHEN 'a' THEN 'aggregate' END
      FROM pg_proc p WHERE p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.classid = 'pg_proc'::regclass AND d.deptype = 'e')
    UNION ALL SELECT 'schema' FROM pg_namespace WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'public') AND nspname !~ '^pg_t'
    UNION ALL SELECT 'comment' FROM pg_description WHERE objoid >= 16384
    UNION ALL SELECT 'index method ' || am.amname::text FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am am ON am.oid = c.relam
      WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace) AND c.relnamespace <> 'pg_toast'::regnamespace
  ) k WHERE kind IS NOT NULL GROUP BY kind ORDER BY kind`

async function census(database: string): Promise<Record<string, number>> {
  const c = await connect({ database })
  try {
    return Object.fromEntries((await rawQuery(c, CENSUS)).rows.map(([k, n]) => [k!, Number(n)]))
  } finally {
    await c.end()
  }
}

/** A is dumped whole by the server's pg_dump and restored into an empty B: the two schema dumps must be equal. */
async function expectDumpRoundTrip(tpl: Template) {
  const a = await createFromTemplate(tpl)
  const b = await createDatabase(`${tpl.label}_restored`)
  await psql(b, await pgDump(a))
  const [da, db] = await Promise.all([
    pgDumpSchema(a, { owners: true, privileges: true }),
    pgDumpSchema(b, { owners: true, privileges: true }),
  ])
  expect(firstDifference(da, db)).toBeNull()
  // O1 as defined: without owners and privileges
  expect(firstDifference(await pgDumpSchema(a), await pgDumpSchema(b))).toBeNull()
  expect(da.length).toBeGreaterThan(5000)
  return { a, b }
}

describe(`kitchen-sink.sql on PostgreSQL ${major}`, () => {
  let db: string
  let counts: Record<string, number>
  beforeAll(async () => {
    db = await createFromTemplate(KITCHEN_SINK)
    counts = await census(db)
  })

  it('has every object kind the PostgreSQL phases cover', () => {
    for (const kind of [
      'schema',
      'table',
      'partitioned table',
      'view',
      'materialized view',
      'sequence',
      'foreign table',
      'index',
      'partitioned index',
      'composite type',
      'enum',
      'domain',
      'range',
      'function',
      'procedure',
      'aggregate',
      'constraint p',
      'constraint u',
      'constraint f',
      'constraint c',
      'constraint x',
      'constraint t',
      'trigger',
      'event trigger',
      'rule',
      'policy',
      'extension',
      'publication',
      'foreign server',
      'statistics',
      'default acl',
      'comment',
      'index method btree',
      'index method hash',
      'index method gin',
      'index method gist',
      'index method spgist',
      'index method brin',
      'index method bloom',
    ]) {
      expect(counts[kind] ?? 0, kind).toBeGreaterThan(0)
    }
  })

  it('has what the major added', async () => {
    const c: pg.Client = await connect({ database: db })
    try {
      const has = async (sql: string) =>
        (await rawQuery(c, `SELECT EXISTS (${sql})::text`)).rows[0]![0] === 'true'
      expect(await has('SELECT 1 FROM pg_index WHERE indnullsnotdistinct')).toBe(true)
      expect(await has("SELECT 1 FROM pg_class WHERE relname = 'bookings' AND relkind = 'p'")).toBe(
        major >= 17,
      )
      expect(await has("SELECT 1 FROM pg_attribute WHERE attgenerated = 'v'")).toBe(major >= 18)
      expect(await has("SELECT 1 FROM pg_class WHERE relname = 'pg19_features'")).toBe(major >= 19)
    } finally {
      await c.end()
    }
  })

  it('keeps its data, awkward values included', async () => {
    const c = await connect({ database: db })
    try {
      const r = await rawQuery(
        c,
        'SELECT email::text, tags::text, attrs::text, avatar::text, notes FROM app.customers ORDER BY id',
      )
      expect(r.rows[0]).toEqual([
        'Ada@Example.org',
        '{math,"with space","quo\\"te",NULL}',
        '{"n": 1.50, "vip": true, "nested": {"a": [1, null]}}',
        '\\xdeadbeef00ff',
        'line one\nline two\ttabbed',
      ])
      const hostile = await rawQuery(c, `SELECT * FROM "Mixed Case"."select" ORDER BY 1`)
      expect(hostile.fields.map((f) => f.name)).toContain('ünï cödé 日本語')
      expect(hostile.fields.map((f) => f.name)).toContain('has"quote')
    } finally {
      await c.end()
    }
  })

  it('survives dump and restore with an identical schema (the O1 comparison)', async () => {
    const { a, b } = await expectDumpRoundTrip(KITCHEN_SINK)
    expect(await census(b)).toEqual(await census(a))
  })
})

describe(`Pagila on PostgreSQL ${major}`, () => {
  let db: string
  beforeAll(async () => {
    db = await createFromTemplate(PAGILA)
  })

  it('loads with its trimmed data and holds its foreign keys', async () => {
    const c = await connect({ database: db })
    try {
      const n = async (t: string) => Number((await rawQuery(c, `SELECT count(*) FROM ${t}`)).rows[0]![0])
      expect(await n('public.film')).toBe(1000)
      expect(await n('public.actor')).toBe(200)
      expect(await n('public.customer')).toBe(599)
      expect(await n('public.rental')).toBe(1499)
      expect(await n('public.payment')).toBe(1499)
      // the partitioned table routes to its monthly partitions
      expect(
        Number((await rawQuery(c, 'SELECT count(DISTINCT tableoid) FROM public.payment')).rows[0]![0]),
      ).toBeGreaterThan(1)
      expect(
        (await rawQuery(c, "SELECT count(*) FROM pg_constraint WHERE contype = 'f' AND NOT convalidated"))
          .rows[0]![0],
      ).toBe('0')
    } finally {
      await c.end()
    }
  })

  it('survives dump and restore with an identical schema', async () => {
    await expectDumpRoundTrip(PAGILA)
  })
})
