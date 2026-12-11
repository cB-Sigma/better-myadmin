import { type Cell, type ObjectRef, ref } from '@bettermyadmin/engine-api'
import type { DdlPort, Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import { SECRET_MASK, givenOptions, maskSecrets, shownOptions } from '../../src/server/objects/more-kinds.ts'
import { admin, collector, dbScope, dropDatabase, freshDatabase, named, request } from './support.ts'

/**
 * Foreign data through the forms of the `ddl` port, with the password of a user mapping never
 * leaving the server, and the kinds that are only read, scripted and dropped.
 */
const DB = named(`more_${process.pid}`)
const engine = createPostgresqlEngine()
const ddl = engine.feature('ddl') as DdlPort
const log = collector()
const db = (...path: [string, string][]): ObjectRef => ref(1, ['database', DB], ...path)
const app = (...path: [string, string][]): ObjectRef => db(['schema', 'app'], ...path)
const rows = (...items: Array<Record<string, Cell>>): Cell => ({ list: items.map((map) => ({ map })) })
const sql = (qs: { text: string }[]): string =>
  qs
    .map((q) =>
      q.text
        .split('\n')
        .filter((l) => !l.startsWith('--'))
        .join('\n'),
    )
    .join('\n')

let s: Session
const create = (r: ObjectRef, kind: string, values: Record<string, Cell>) =>
  ddl.apply(s, { ref: r, before: null, after: { kind, values } })
const alter = async (
  r: ObjectRef,
  change: (v: Record<string, Cell>) => Record<string, Cell>,
  how: 'apply' | 'script' = 'apply',
) => {
  const before = await ddl.properties(s, r)
  return ddl[how](s, { ref: r, before, after: { kind: before.kind, values: change({ ...before.values }) } })
}
const drop = async (r: ObjectRef, options: Record<string, Cell> = {}) =>
  ddl.apply(s, { ref: r, before: await ddl.properties(s, r), after: null, options })
const one = async (text: string): Promise<string | null> => {
  let out: string | null = null
  for await (const item of s.execute({ language: 'sql:postgresql', text }))
    if (item.kind === 'rows' && item.rows[0]) out = item.rows[0][0] as string | null
  return out
}

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(DB, 'CREATE SCHEMA app')
  await admin(DB, 'CREATE EXTENSION postgres_fdw')
  s = await engine.connector.open(request(dbScope(DB), { log }))
})
afterAll(async () => {
  s?.release()
  await engine.connector.closeAll()
  await dropDatabase(DB)
})

describe('secrets in options', () => {
  it('masks what is shown and keeps what a mask stands for', () => {
    expect(shownOptions(['user=reader', 'password=s3cret'])).toBe(`user=reader\npassword=${SECRET_MASK}`)
    expect(givenOptions(`user=writer\npassword=${SECRET_MASK}`, ['user=reader', 'password=s3cret'])).toEqual([
      'user=writer',
      'password=s3cret',
    ])
    expect(() => givenOptions(`password=${SECRET_MASK}`, [])).toThrow(/no value to keep/)
    expect(() => givenOptions('nonsense', [])).toThrow(/key=value/)
    expect(
      maskSecrets(`CREATE USER MAPPING FOR PUBLIC SERVER far OPTIONS ("user" 'a', password 'it''s')`),
    ).toBe(`CREATE USER MAPPING FOR PUBLIC SERVER far OPTIONS ("user" 'a', password '${SECRET_MASK}')`)
    expect(maskSecrets("SELECT 'password ''x'''")).toBe("SELECT 'password ''x'''")
  })
})

describe('foreign data', () => {
  it('creates a server, alters its options in place and renames it', async () => {
    const far = db(['foreign-server', 'far'])
    const made = await create(far, 'foreign-server', {
      name: 'far',
      wrapper: 'postgres_fdw',
      options: 'host=db.example\ndbname=shop',
      comment: 'the shop',
    })
    expect(sql(made)).toMatch(
      /CREATE SERVER far FOREIGN DATA WRAPPER postgres_fdw OPTIONS \(host 'db.example', dbname 'shop'\)/,
    )
    expect((await ddl.properties(s, far)).values).toMatchObject({
      name: 'far',
      wrapper: 'postgres_fdw',
      options: 'host=db.example\ndbname=shop',
      comment: 'the shop',
    })
    const changed = await alter(far, (v) => ({
      ...v,
      options: 'host=db2.example\ndbname=shop\nport=5433',
      version: '17',
    }))
    expect(sql(changed)).toBe(
      `ALTER SERVER far VERSION '17' OPTIONS (SET host 'db2.example', ADD port '5433');`,
    )
    const renamed = await alter(far, (v) => ({ ...v, name: 'shop' }))
    expect(sql(renamed)).toBe('ALTER SERVER far RENAME TO shop;')
    const list = await ddl.list(s, db(), 'foreign-server')
    expect(list.map((x) => x.label)).toEqual(['shop'])
    expect(list[0]?.ref.path.map((x) => x.kind)).toEqual(['database', 'foreign-server'])
  })

  it('keeps the password of a user mapping on the server', async () => {
    const r = db(['user-mapping', 'PUBLIC@shop'])
    log.entries.length = 0
    const made = await create(r, 'user-mapping', {
      server: 'shop',
      options: 'user=reader\npassword=s3cret-One',
    })
    expect(sql(made)).toBe(
      `CREATE USER MAPPING FOR PUBLIC SERVER shop OPTIONS ("user" 'reader', password '${SECRET_MASK}');`,
    )
    expect(await one("SELECT umoptions::text FROM pg_user_mappings WHERE srvname = 'shop'")).toBe(
      '{user=reader,password=s3cret-One}',
    )
    const shown = await ddl.properties(s, r)
    expect(shown.values.options).toBe(`user=reader\npassword=${SECRET_MASK}`)
    expect(sql(await ddl.definition(s, r))).not.toContain('s3cret')
    // the mask sent back keeps the password; another value replaces it
    const same = await alter(r, (v) => ({ ...v, options: `user=writer\npassword=${SECRET_MASK}` }))
    expect(sql(same)).toBe(`ALTER USER MAPPING FOR PUBLIC SERVER shop OPTIONS (SET "user" 'writer');`)
    const other = await alter(r, (v) => ({ ...v, options: 'user=writer\npassword=s3cret-Two' }))
    expect(sql(other)).toBe(
      `ALTER USER MAPPING FOR PUBLIC SERVER shop OPTIONS (SET password '${SECRET_MASK}');`,
    )
    expect(await one("SELECT umoptions::text FROM pg_user_mappings WHERE srvname = 'shop'")).toBe(
      '{user=writer,password=s3cret-Two}',
    )
    // neither the answers nor the statement log held a password
    const logged = JSON.stringify(log.entries)
    expect(logged).not.toContain('s3cret')
    expect(log.entries.some((e) => e.redacted === true && /USER MAPPING/.test(e.query.text))).toBe(true)
    await expect(
      create(db(['user-mapping', 'postgres@shop']), 'user-mapping', { user: 'PUBLIC', server: 'shop' }),
    ).rejects.toThrow(/addressed as role@server/)
  })

  it('creates and alters a foreign table', async () => {
    const r = app(['foreign-table', 'orders'])
    const made = await create(r, 'foreign-table', {
      name: 'orders',
      server: 'shop',
      foreignOptions: 'schema_name=public\ntable_name=orders',
      columns: rows(
        { name: 'id', type: 'integer', notNull: 'true' },
        { name: 'total', type: 'numeric(10,2)' },
      ),
      comment: 'over there',
    })
    expect(sql(made)).toMatch(/CREATE FOREIGN TABLE app\.orders/)
    expect(sql(made)).toMatch(/SERVER shop\s+OPTIONS \(schema_name 'public', table_name 'orders'\)/)
    expect(await one("SELECT obj_description('app.orders'::regclass)")).toBe('over there')
    const v = (await ddl.properties(s, r)).values
    expect(v).toMatchObject({ server: 'shop', foreignOptions: 'schema_name=public\ntable_name=orders' })
    expect(v.unlogged).toBeUndefined()
    const changed = await alter(r, (x) => ({
      ...x,
      foreignOptions: 'schema_name=sales\ntable_name=orders',
      columns: rows(
        { name: 'id', was: 'id', type: 'integer', notNull: 'true' },
        { name: 'total', was: 'total', type: 'numeric(12,2)' },
        { name: 'note', type: 'text' },
      ),
    }))
    const text = sql(changed)
    expect(text).toContain("ALTER FOREIGN TABLE app.orders OPTIONS (SET schema_name 'sales')")
    expect(text).toMatch(/ALTER FOREIGN TABLE app\.orders ADD COLUMN note text/)
    expect(text).not.toMatch(/DROP|CREATE/)
    await expect(alter(r, (x) => ({ ...x, server: 'elsewhere' }), 'script')).rejects.toThrow(/another server/)
    // the table kind does not answer for it, and the other way round
    expect((await ddl.list(s, app(), 'foreign-table')).map((x) => x.label)).toEqual(['orders'])
    expect((await ddl.list(s, app(), 'table')).map((x) => x.label)).toEqual([])
  })

  it('creates a wrapper and drops foreign data, with what depends on it when asked', async () => {
    const w = db(['foreign-data-wrapper', 'mine'])
    const made = await create(w, 'foreign-data-wrapper', {
      name: 'mine',
      handler: 'public.postgres_fdw_handler',
      validator: 'public.postgres_fdw_validator',
    })
    expect(sql(made)).toMatch(
      /CREATE FOREIGN DATA WRAPPER mine HANDLER public\.postgres_fdw_handler VALIDATOR public\.postgres_fdw_validator/,
    )
    const changed = await alter(w, (v) => ({ ...v, validator: null, options: 'debug=on' }))
    expect(sql(changed)).toBe(`ALTER FOREIGN DATA WRAPPER mine NO VALIDATOR OPTIONS (ADD debug 'on');`)
    await drop(w)
    expect(await ddl.list(s, db(), 'foreign-data-wrapper')).toEqual([])
    const shop = db(['foreign-server', 'shop'])
    await expect(drop(shop)).rejects.toThrow()
    const dropped = sql(await drop(shop, { cascade: 'true' }))
    expect(dropped).toMatch(/DROP SERVER shop CASCADE/)
    expect(await ddl.list(s, app(), 'foreign-table')).toEqual([])
    expect(await ddl.list(s, db(), 'user-mapping')).toEqual([])
  })
})

describe('kinds that are read, scripted and dropped', () => {
  const SETUP = [
    "CREATE COLLATION app.german (provider = icu, locale = 'de-DE')",
    'CREATE FUNCTION app.int_to_bool(integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT $1 <> 0 $$',
    'CREATE DOMAIN app.flag AS integer',
    'CREATE TYPE app.pair AS (a integer, b integer)',
    'CREATE FUNCTION app.pair_eq(app.pair, app.pair) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT $1.a = $2.a AND $1.b = $2.b $$',
    'CREATE OPERATOR app.=== (LEFTARG = app.pair, RIGHTARG = app.pair, FUNCTION = app.pair_eq)',
    'CREATE CAST (app.pair AS boolean) WITH INOUT AS ASSIGNMENT',
    'CREATE FUNCTION app.add2(integer, integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT $1 + $2 $$',
    "CREATE AGGREGATE app.total(integer) (SFUNC = app.add2, STYPE = integer, INITCOND = '0')",
    'CREATE TEXT SEARCH DICTIONARY app.plain (TEMPLATE = pg_catalog.simple, STOPWORDS = english)',
    'CREATE TEXT SEARCH CONFIGURATION app.words (PARSER = pg_catalog."default")',
    'ALTER TEXT SEARCH CONFIGURATION app.words ADD MAPPING FOR asciiword WITH app.plain',
    'CREATE TABLE app.t (a integer, b integer)',
    'CREATE STATISTICS app.t_ab (dependencies) ON a, b FROM app.t',
    'CREATE OPERATOR FAMILY app.pair_ops USING hash',
    'CREATE PUBLICATION bma_more_pub FOR TABLE app.t',
    "COMMENT ON COLLATION app.german IS 'for names'",
  ]
  const CASES: Array<
    [kind: string, where: () => ObjectRef, label: string, definition: RegExp, read: Record<string, Cell>]
  > = [
    [
      'collation',
      app,
      'german',
      /CREATE COLLATION app\.german/,
      { provider: 'icu', locale: 'de-DE', comment: 'for names' },
    ],
    ['operator', app, '===(app.pair,app.pair)', /CREATE OPERATOR app\.===/, { procedure: 'app.pair_eq' }],
    [
      'cast',
      db,
      'app.pair AS boolean',
      /CREATE CAST \(app\.pair AS boolean\) WITH INOUT AS ASSIGNMENT/,
      { context: 'assignment' },
    ],
    ['aggregate', app, 'total(integer)', /CREATE AGGREGATE app\.total/, { arguments: 'integer' }],
    [
      'text-search-dictionary',
      app,
      'plain',
      /CREATE TEXT SEARCH DICTIONARY app\.plain/,
      { template: 'pg_catalog.simple' },
    ],
    [
      'text-search-configuration',
      app,
      'words',
      /CREATE TEXT SEARCH CONFIGURATION app\.words/,
      { mappings: 'asciiword: app.plain' },
    ],
    ['statistics', app, 't_ab', /CREATE STATISTICS app\.t_ab/, {}],
    [
      'operator-family',
      app,
      'pair_ops USING hash',
      /CREATE OPERATOR FAMILY app\.pair_ops USING hash/,
      { accessMethod: 'hash' },
    ],
    [
      'publication',
      db,
      'bma_more_pub',
      /CREATE PUBLICATION bma_more_pub/,
      { tables: 'app.t', allTables: 'false' },
    ],
  ]

  beforeAll(async () => {
    for (const st of SETUP) await admin(DB, st)
  })

  it('lists, reads and scripts each', async () => {
    for (const [kind, where, label, definition, read] of CASES) {
      const list = await ddl.list(s, where(), kind)
      expect(
        list.map((x) => x.label),
        kind,
      ).toEqual([label])
      const r = list[0]?.ref as ObjectRef
      expect((await ddl.properties(s, r)).values, kind).toMatchObject(read)
      expect(sql(await ddl.definition(s, r)), kind).toMatch(definition)
    }
  })

  it('has no form for them', async () => {
    await expect(create(app(['collation', 'other']), 'collation', { name: 'other' })).rejects.toThrow(
      /has no form here/,
    )
    const spec = ddl.kinds(s).find((k) => k.kind === 'cast')
    expect(spec?.actions).toEqual(['drop'])
    expect(spec?.parentKinds).toEqual(['database'])
  })

  it('drops each, with what depends on it only when asked', async () => {
    // the text search configuration needs the dictionary
    const dictionary = app(['text-search-dictionary', 'plain'])
    await expect(drop(dictionary)).rejects.toThrow()
    for (const [kind, where, label] of [...CASES].reverse()) {
      const r = (await ddl.list(s, where(), kind)).find((x) => x.label === label)?.ref
      if (r === undefined) continue
      const done = sql(await drop(r))
      expect(done, kind).toMatch(/^(DROP|ALTER) /)
      expect(
        (await ddl.list(s, where(), kind)).map((x) => x.label),
        kind,
      ).toEqual([])
    }
  })
})
