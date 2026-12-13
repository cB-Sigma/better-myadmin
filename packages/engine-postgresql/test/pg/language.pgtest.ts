import { type Cell, type ColumnMeta, type RecordId, ref } from '@bettermyadmin/engine-api'
import type { Session, SqlLanguagePort } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import {
  admin,
  collect,
  dbScope,
  dropDatabase,
  freshDatabase,
  named,
  ofKind,
  request,
  rowsOf,
  sql,
} from './support.ts'

const DB = named('language')
const engine = createPostgresqlEngine()
const { connector, catalog, data } = engine
const port = engine.feature('sqlLanguage') as SqlLanguagePort
const item = ref(1, ['database', DB], ['schema', 'app'], ['table', 'item'])
const keyless = ref(1, ['database', DB], ['schema', 'app'], ['table', 'log'])
let s: Session

const run = async (text: string) => rowsOf(await collect(s.execute(sql(text))))
const columnsOf = async (text: string): Promise<ColumnMeta[]> =>
  ofKind(await collect(s.execute(sql(text))), 'columns')[0]?.columns ?? []

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    DB,
    `CREATE SCHEMA app;
     CREATE TABLE app.item (id int PRIMARY KEY, label text NOT NULL, qty int DEFAULT 1, note text,
                            made timestamptz NOT NULL DEFAULT now());
     INSERT INTO app.item (id, label, qty, note)
       SELECT n, 'item ' || n, n % 5, CASE WHEN n % 2 = 0 THEN 'it''s \\ even' END FROM generate_series(1, 30) n;
     CREATE TABLE app.log (at int, line text);
     INSERT INTO app.log VALUES (1, 'a'), (2, 'b');
     CREATE TABLE app.other (id int PRIMARY KEY, item_id int);`,
  )
  s = await connector.openDedicated(request(dbScope(DB)))
})
afterAll(async () => {
  s.release()
  await connector.closeAll()
  await dropDatabase(DB)
})

describe('session', () => {
  it('names its server, its settings and its transaction status', async () => {
    expect(s.server).toMatchObject({ index: 1, engine: 'postgresql' })
    expect(s.settings).toEqual({ database: DB, standardConformingStrings: 'on' })
    expect(s.transaction).toBe('idle')
    await collect(s.execute(sql('BEGIN')))
    expect(s.transaction).toBe('open')
    await collect(s.execute(sql('SELECT 1/0')))
    expect(s.transaction).toBe('failed')
    await collect(s.execute(sql('ROLLBACK')))
    expect(s.transaction).toBe('idle')
  })

  it('refuses an unbuffered query of more than one statement, and runs nothing', async () => {
    const items = await collect(
      s.execute(sql("INSERT INTO app.log VALUES (9, 'never'); SELECT 1"), { unbuffered: true }),
    )
    expect(items).toHaveLength(1)
    expect(ofKind(items, 'error')[0]?.error).toMatchObject({
      engine: 'postgresql',
      kind: 'other',
      message: 'An unbuffered query takes one statement',
      sqlState: null,
    })
    expect(await run('SELECT count(*) FROM app.log WHERE at = 9')).toEqual([['0']])
    // one statement, with a semicolon inside a string and one after it, streams
    const one = await collect(s.execute(sql("SELECT ';' AS x;"), { unbuffered: true }))
    expect(rowsOf(one)).toEqual([[';']])
  })

  it('runs every statement of a script or none: the first failure is the only item', async () => {
    const ok = await collect(s.execute(sql('SELECT 1; SELECT 2, 3; SET search_path TO app, public')))
    expect(ofKind(ok, 'done')).toHaveLength(3)
    expect(rowsOf(ok)).toEqual([['1'], ['2', '3']])
    const failed = await collect(s.execute(sql("INSERT INTO app.log VALUES (8, 'gone'); SELECT 1/0")))
    expect(failed.map((i) => i.kind)).toEqual(['error'])
    expect(await run('SELECT count(*) FROM app.log WHERE at = 8')).toEqual([['0']])
    await collect(s.execute(sql('RESET search_path')))
  })
})

describe('quoting', () => {
  it('quotes any name as one identifier and refuses an empty one', async () => {
    expect(port.quoteIdentifier('plain')).toBe('"plain"')
    expect(port.quoteIdentifier('a"b')).toBe('"a""b"')
    expect(port.quoteIdentifier('*')).toBe('"*"')
    expect(() => port.quoteIdentifier('')).toThrow(RangeError)
    expect(await run(`SELECT 1 AS ${port.quoteIdentifier('*')}`)).toEqual([['1']])
  })

  it('writes a constant the session reads back, whatever standard_conforming_strings is', async () => {
    const value = "it's a \\ back\\'slash"
    expect(port.quoteLiteral(value, s)).toBe("'it''s a \\ back\\''slash'")
    expect(await run(`SELECT ${port.quoteLiteral(value, s)}`)).toEqual([[value]])
    await collect(s.execute(sql('SET standard_conforming_strings = off')))
    try {
      expect(s.settings.standardConformingStrings).toBe('off')
      expect(port.quoteLiteral(value, s)).toMatch(/^E'/)
      expect(await run(`SELECT ${port.quoteLiteral(value, s)}`)).toEqual([[value]])
      // the splitter follows the session: the backslash escapes the quote, so this is one statement
      expect(port.split("SELECT 'a\\'; SELECT 2'", s)).toHaveLength(1)
    } catch (e) {
      // from 19 the setting cannot be turned off
      if (s.identity.versionInt < 190000) throw e
    } finally {
      await collect(s.execute(sql('RESET standard_conforming_strings')))
    }
    expect(s.settings.standardConformingStrings).toBe('on')
    expect(port.split("SELECT 'a\\'; SELECT 2'", s)).toHaveLength(2)
  })

  it('qualifies inside the database', () => {
    expect(port.qualify(item)).toBe('"app"."item"')
    expect(port.qualify(ref(1, ['database', DB], ['schema', 'we"ird']))).toBe('"we""ird"')
    expect(port.qualify(ref(1, ['database', DB]))).toBe(`"${DB}"`)
  })
})

describe('split and classify', () => {
  it('splits a script into statements at their place', () => {
    const script = "SELECT 1;\n-- note\nSELECT ';' ; ; DO $$ BEGIN PERFORM 1; END $$;\nSELECT 3"
    const parts = port.split(script, s)
    for (const p of parts) expect(script.slice(p.start, p.end)).toBe(p.text)
    expect(parts.map((p) => p.text)).toEqual([
      'SELECT 1',
      "-- note\nSELECT ';'",
      'DO $$ BEGIN PERFORM 1; END $$',
      'SELECT 3',
    ])
    expect(port.split('', s)).toEqual([])
    // the delimiter of a PostgreSQL script is always the semicolon
    expect(port.split('SELECT 1; SELECT 2', s, { delimiter: '$$' })).toHaveLength(2)
  })

  it('classifies by one-word type, effect and what can be paged', () => {
    const of = (text: string) => port.classify(text, s)
    expect(of('SELECT * FROM app.item')).toMatchObject({
      type: 'SELECT',
      returnsRows: true,
      pageable: true,
      effect: 'read',
      standalone: false,
      switchesTo: null,
      reloads: false,
      target: null,
    })
    expect(of('select * from app.item;').pageable).toBe(true)
    expect(of('WITH x AS (SELECT 1) SELECT * FROM x')).toMatchObject({ type: 'WITH', effect: 'read' })
    expect(of('WITH d AS (DELETE FROM app.log RETURNING *) SELECT * FROM d')).toMatchObject({
      type: 'WITH',
      effect: 'data',
      pageable: false,
    })
    expect(of('SELECT * INTO app.copy FROM app.item')).toMatchObject({
      effect: 'structure',
      pageable: false,
      reloads: true,
    })
    expect(of('INSERT INTO app.log VALUES (1)')).toMatchObject({ type: 'INSERT', effect: 'data' })
    expect(of('INSERT INTO app.log VALUES (1) RETURNING at').returnsRows).toBe(true)
    expect(of('CREATE TABLE app.x (a int)')).toMatchObject({
      type: 'CREATE',
      effect: 'structure',
      reloads: true,
      native: { keyword: 'CREATE TABLE', kind: 'ddl' },
    })
    expect(of('VACUUM app.item')).toMatchObject({ type: 'VACUUM', standalone: true, effect: 'other' })
    expect(of('CREATE DATABASE x').standalone).toBe(true)
    expect(of('SET search_path TO app')).toMatchObject({ type: 'SET', effect: 'session' })
    expect(of('BEGIN').effect).toBe('session')
    expect(of('SHOW server_version')).toMatchObject({ type: 'SHOW', returnsRows: true, effect: 'read' })
    expect(of('EXPLAIN SELECT 1')).toMatchObject({ type: 'EXPLAIN', returnsRows: true, effect: 'read' })
    expect(of('EXPLAIN ANALYZE DELETE FROM app.log').effect).toBe('other')
    expect(of('')).toMatchObject({ type: '', returnsRows: false, pageable: false })
    expect(of('SELECT 1; SELECT 2').pageable).toBe(false)
  })
})

describe('rewrite', () => {
  it('adds a limit and an offset that the server accepts', async () => {
    const paged = port.rewrite('SELECT id FROM app.item ORDER BY id;', { limit: 3, offset: 4 }, s)
    expect(paged).toBe('SELECT id FROM app.item ORDER BY id\nLIMIT 3 OFFSET 4')
    expect(await run(paged as string)).toEqual([['5'], ['6'], ['7']])
    // a limit of its own is kept: the page is taken from what the statement returns
    const inner = port.rewrite('SELECT id FROM app.item ORDER BY id LIMIT 5', { limit: 3, offset: 4 }, s)
    expect(await run(inner as string)).toEqual([['5']])
    expect(await run(port.rewrite('TABLE app.log', { limit: 1 }, s) as string)).toHaveLength(1)
    expect(await run(port.rewrite('VALUES (1), (2), (3)', { limit: 2 }, s) as string)).toHaveLength(2)
  })

  it('replaces the order of the result, alone and with a limit', async () => {
    const by = [
      { column: 'qty', dir: 'desc' },
      { column: 'id', dir: 'asc' },
    ] as const
    const sorted = port.rewrite('SELECT id, qty FROM app.item ORDER BY id -- by id', { orderBy: by }, s)
    expect(sorted).toBe(
      // the comment after the statement is not part of what is wrapped, and is sent after it
      'SELECT * FROM (\nSELECT id, qty FROM app.item ORDER BY id\n) AS bma_sort\nORDER BY "qty" DESC, "id" ASC\n-- by id',
    )
    expect((await run(sorted as string)).slice(0, 3)).toEqual([
      ['4', '4'],
      ['9', '4'],
      ['14', '4'],
    ])
    const page = port.rewrite('SELECT id, qty FROM app.item', { orderBy: by, limit: 2, offset: 1 }, s)
    expect(await run(page as string)).toEqual([
      ['9', '4'],
      ['14', '4'],
    ])
    // a column whose name needs quoting
    const odd = port.rewrite(
      'SELECT id AS "My ""Id""" FROM app.item',
      {
        orderBy: [{ column: 'My "Id"', dir: 'desc' }],
        limit: 1,
      },
      s,
    )
    expect(await run(odd as string)).toEqual([['30']])
  })

  it('returns null for what cannot be rewritten, and the statement when nothing is asked', () => {
    const by = [{ column: 'id', dir: 'asc' }] as const
    for (const text of [
      'INSERT INTO app.log VALUES (1) RETURNING at',
      'SELECT * INTO app.copy FROM app.item',
      'WITH d AS (DELETE FROM app.log RETURNING *) SELECT * FROM d',
      'SHOW server_version',
      'SELECT 1; SELECT 2',
      "SELECT 'unclosed",
      '',
    ]) {
      expect(port.rewrite(text, { limit: 10 }, s), text).toBeNull()
      expect(port.rewrite(text, { orderBy: by }, s), text).toBeNull()
    }
    expect(port.rewrite('SHOW server_version', {}, s)).toBe('SHOW server_version')
    expect(port.rewrite('SELECT 1', { offset: 0, orderBy: [] }, s)).toBe('SELECT 1')
    expect(port.rewrite('SELECT 1', { offset: 5 }, s)).toBeNull()
    expect(port.rewrite('SELECT 1', { offset: 5, orderBy: by }, s)).toBeNull()
  })
})

describe('editable source', () => {
  const source = async (text: string) => port.editableSource(text, await columnsOf(text), s, catalog)

  it('is the one relation of the result when a whole key is among the columns', async () => {
    expect(await source('SELECT id, label FROM app.item')).toEqual(item)
    expect(await source('SELECT label AS l, id AS i FROM app.item WHERE qty > 1')).toEqual(item)
    expect(await source('SELECT * FROM app.item')).toEqual(item)
  })

  it('is null without the key, with an expression, with two relations or with no key at all', async () => {
    expect(await source('SELECT label FROM app.item')).toBeNull()
    expect(await source('SELECT id, upper(label) FROM app.item')).toBeNull()
    expect(await source('SELECT i.id, o.id FROM app.item i JOIN app.other o ON o.item_id = i.id')).toBeNull()
    expect(await source('SELECT at, line FROM app.log')).toBeNull()
    expect(await source('SELECT 1')).toBeNull()
    expect(await port.editableSource('', [], s, catalog)).toBeNull()
    expect(keyless.path).toHaveLength(3)
  })
})

describe('filters', () => {
  it('compiles a filter to text that stands on its own', async () => {
    const description = await catalog.describe(s, item)
    const text = await port.compileFilter(
      {
        and: [
          { field: ['qty'], op: 'in', values: ['3', '4'] },
          { field: ['note'], op: 'contains', value: "it's \\" },
          { not: { field: ['label'], op: 'isNull' } },
          { raw: { language: 'sql:postgresql', text: 'id > $1', params: ['10'] } },
        ],
      },
      description,
      s,
    )
    expect(text).not.toMatch(/\$\d/)
    expect(text).not.toContain('_r.')
    expect(text).toContain('"qty" IN (\'3\'::')
    expect(await run(`SELECT id FROM app.item WHERE ${text} ORDER BY id`)).toEqual([
      ['14'],
      ['18'],
      ['24'],
      ['28'],
    ])
    expect(await port.compileFilter({ and: [] }, description, s)).toBe('TRUE')
  })

  it('takes the parameters of a raw filter in browse and count', async () => {
    const filter = {
      and: [
        { field: ['qty'], op: 'ge', value: '2' },
        {
          raw: {
            language: 'sql:postgresql',
            text: "label <> $2 AND id < $1 AND note IS DISTINCT FROM '$1'",
            params: ['12', 'item 7'],
          },
        },
      ],
    }
    const page = await data.browse(s, {
      container: item,
      filter,
      sort: [{ field: ['id'], dir: 'asc' }],
      page: { offset: 0, limit: 50 },
      projection: [['id']],
    })
    expect(page.records.map((r) => (r.values as Cell[])[0])).toEqual(['2', '3', '4', '8', '9'])
    expect(await data.count(s, { container: item, filter, mode: 'exact' })).toEqual({
      value: 5,
      quality: 'exact',
    })
    await expect(
      data.count(s, {
        container: item,
        filter: { raw: { language: 'sql:postgresql', text: 'id < $2', params: ['1'] } },
      }),
    ).rejects.toThrow(/uses \$2/)
  })
})

describe('records as stored', () => {
  it('returns each inserted and updated record when asked', async () => {
    const inserted = await data.apply(
      s,
      {
        container: item,
        changes: [
          {
            op: 'insert',
            values: [
              { field: ['id'], value: '100' },
              { field: ['label'], value: 'new' },
            ],
          },
        ],
      },
      { returning: true },
    )
    const record = inserted.results[0]?.record
    expect(record?.id).toBe(inserted.results[0]?.id)
    const values = record?.values as Cell[]
    // the defaults the server applied are there
    expect(values.slice(0, 4)).toEqual(['100', 'new', '1', null])
    expect(values[4]).toMatch(/^\d{4}-\d\d-\d\d /)
    expect(inserted.executed[0]?.text).toContain(
      'RETURNING _r."id", _r."label", _r."qty", _r."note", _r."made"',
    )

    const id = inserted.results[0]?.id as RecordId
    const changed = await data.apply(
      s,
      {
        container: item,
        changes: [
          { op: 'update', id, set: [{ field: ['label'], value: 'x', fn: 'upper' }] },
          { op: 'delete', id },
        ],
      },
      { returning: true },
    )
    expect((changed.results[0]?.record?.values as Cell[])[1]).toBe('X')
    expect(changed.results[1]).toEqual({ affected: 1, id: null })

    // not asked for: only the identity comes back
    const plain = await data.apply(s, {
      container: keyless,
      changes: [{ op: 'insert', values: [{ field: ['at'], value: '3' }] }],
    })
    expect(plain.results[0]).not.toHaveProperty('record')
    const whole = await data.apply(
      s,
      { container: keyless, changes: [{ op: 'insert', values: [{ field: ['at'], value: '4' }] }] },
      { returning: true },
    )
    expect(whole.results[0]?.record?.values).toEqual(['4', null])
    expect(whole.results[0]?.record?.id).toBe(whole.results[0]?.id)
  })
})

describe('changes: the relations a statement would change', () => {
  const changes = (text: string) => (port.changes as NonNullable<typeof port.changes>)(text, s)
  const told = async (text: string) =>
    (await changes(text)).map(
      (c) => `${c.operation} ${c.container.path.map((p) => p.name).join('.')} [${c.effect}]`,
    )

  it('resolves an unqualified name through the session’s search path', async () => {
    expect(await told('INSERT INTO item (id, label) VALUES (99, $$x$$)')).toEqual([])
    await collect(s.execute(sql('SET search_path = app')))
    try {
      expect(await told('INSERT INTO item (id, label) VALUES (99, $$x$$)')).toEqual([
        `INSERT ${DB}.app.item [data]`,
      ])
      expect(await told('ALTER TABLE item ADD COLUMN x int')).toEqual([
        `ALTER TABLE ${DB}.app.item [structure]`,
      ])
      // a table that is about to be made is named by where it would be made
      expect(await told('CREATE TABLE fresh (id int)')).toEqual([`CREATE TABLE ${DB}.app.fresh [structure]`])
    } finally {
      await collect(s.execute(sql('RESET search_path')))
    }
    expect(await told('CREATE TABLE fresh (id int)')).toEqual([`CREATE TABLE ${DB}.public.fresh [structure]`])
    expect(await told('CREATE TABLE app.fresh (id int)')).toEqual([
      `CREATE TABLE ${DB}.app.fresh [structure]`,
    ])
  })

  it('names the kind the catalog has, and the table of an index', async () => {
    await admin(
      DB,
      'CREATE VIEW app.item_view AS SELECT id FROM app.item; CREATE INDEX item_qty ON app.item (qty)',
    )
    try {
      const view = await changes('DROP VIEW app.item_view')
      expect(view[0]?.container.path[2]).toEqual({ kind: 'view', name: 'item_view' })
      expect(await told('DROP INDEX app.item_qty')).toEqual([`DROP INDEX ${DB}.app.item [structure]`])
      expect(await told('ALTER INDEX app.item_qty RENAME TO q')).toEqual([
        `ALTER INDEX ${DB}.app.item [structure]`,
      ])
      // an index is not a relation a statement changes rows of
      expect(await told('DROP TABLE app.item_qty')).toEqual([])
    } finally {
      await admin(DB, 'DROP VIEW app.item_view; DROP INDEX app.item_qty')
    }
  })

  it('answers for each table of a statement that names several, and for none it cannot find', async () => {
    expect(await told('TRUNCATE app.log, app.other, app.nothing')).toEqual([
      `TRUNCATE ${DB}.app.log [data]`,
      `TRUNCATE ${DB}.app.other [data]`,
    ])
    expect(await told('DELETE FROM other_db.app.item')).toEqual([])
    expect(await told(`DELETE FROM "${DB}".app.item`)).toEqual([`DELETE ${DB}.app.item [data]`])
    expect(await told('SELECT * FROM app.item')).toEqual([])
  })

  it('answers nothing, without failing, in a transaction that has failed', async () => {
    await collect(s.execute(sql('BEGIN')))
    await collect(s.execute(sql('SELECT 1/0')))
    try {
      expect(await told('DELETE FROM app.item')).toEqual([])
    } finally {
      await collect(s.execute(sql('ROLLBACK')))
    }
    expect(await told('DELETE FROM app.item')).toEqual([`DELETE ${DB}.app.item [data]`])
  })
})
