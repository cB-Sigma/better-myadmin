import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { type Cell, type ObjectRef, type RecordId, ref } from '@bettermyadmin/engine-api'
import type { Engine, Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSqliteEngine } from '../../src/server/index.ts'
import { inDatabase, request, run, script, serverOf, workspace } from './support.ts'

/** The engine on what is SQLite's own: rowids, loose and strict typing, locks, WAL, stored definitions. */
const ws = workspace('engine')
const DB = 'shop.db'
const SERVER = serverOf(ws.root, { busy_timeout: 150 })
const t = (name: string): ObjectRef => ref(1, ['database', DB], ['schema', 'main'], ['table', name])
const dbRef: ObjectRef = ref(1, ['database', DB])
const mainRef: ObjectRef = ref(1, ['database', DB], ['schema', 'main'])

const SCHEMA = [
  'PRAGMA journal_mode = WAL',
  `CREATE TABLE author (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL COLLATE NOCASE, -- the name as printed
     born INT CHECK (born > 0),
     CONSTRAINT name_given CHECK (length(name) > 0)
   )`,
  `CREATE TABLE book (
     isbn TEXT NOT NULL,
     edition INT NOT NULL,
     author_id INTEGER REFERENCES author (id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
     title TEXT,
     pages INT DEFAULT 100,
     words INT GENERATED ALWAYS AS (pages * 250) VIRTUAL,
     label TEXT AS (isbn || '/' || edition) STORED,
     PRIMARY KEY (isbn, edition)
   ) WITHOUT ROWID`,
  'CREATE TABLE strict_t (id INTEGER PRIMARY KEY, n INT NOT NULL, r REAL, x TEXT, b BLOB, a ANY) STRICT',
  'CREATE TABLE loose (n INTEGER, x TEXT, anything)',
  'CREATE TABLE nullable_key (k TEXT PRIMARY KEY, v TEXT)',
  'CREATE UNIQUE INDEX book_title ON book (title) WHERE title IS NOT NULL',
  'CREATE INDEX author_lower ON author (lower(name), born DESC)',
  'CREATE VIEW titles AS SELECT title, name FROM book JOIN author ON author.id = book.author_id',
  `CREATE TRIGGER book_touch AFTER UPDATE OF title ON book
   BEGIN
     UPDATE author SET born = born WHERE id = new.author_id;
     SELECT CASE WHEN new.title = '' THEN RAISE(ABORT, 'a title; please') END;
   END`,
  'CREATE VIRTUAL TABLE notes USING fts5 (body)',
  "INSERT INTO author (name, born) VALUES ('Ada', 1815), ('Grace', 1906)",
  "INSERT INTO book (isbn, edition, author_id, title) VALUES ('111', 1, 1, 'Notes'), ('111', 2, 1, NULL), ('222', 1, 2, 'Compilers')",
]

let engine: Engine
const opened: Session[] = []

async function session(dedicated = true, login?: string): Promise<Session> {
  const req = request(SERVER, inDatabase(DB), login)
  const s = dedicated ? await engine.connector.openDedicated(req) : await engine.connector.open(req)
  opened.push(s)
  return s
}

const page = (s: Session, table: string, sort: string[] = []) =>
  engine.data.browse(s, {
    container: t(table),
    filter: null,
    sort: sort.map((f) => ({ field: [f], dir: 'asc' as const })),
    page: { offset: 0, limit: 100 },
  })

const set = (values: Record<string, Cell>) =>
  Object.entries(values).map(([f, value]) => ({ field: [f], value }))

async function insert(s: Session, table: string, values: Record<string, Cell>) {
  const r = await engine.data.apply(
    s,
    { container: t(table), changes: [{ op: 'insert', values: set(values) }] },
    { returning: true },
  )
  return r.results[0] as (typeof r.results)[number]
}

async function update(s: Session, table: string, id: RecordId, values: Record<string, Cell>) {
  const r = await engine.data.apply(
    s,
    { container: t(table), changes: [{ op: 'update', id, set: set(values) }] },
    { returning: true },
  )
  return r.results[0] as (typeof r.results)[number]
}

async function remove(s: Session, table: string, id: RecordId) {
  const r = await engine.data.apply(s, { container: t(table), changes: [{ op: 'delete', id }] })
  return r.results[0] as (typeof r.results)[number]
}

beforeAll(() => {
  engine = createSqliteEngine()
  script(ws.path(DB), ...SCHEMA)
})

afterAll(async () => {
  for (const s of opened) s.release()
  await engine.connector.closeAll()
  ws.cleanup()
})

describe('catalogue', () => {
  it('lists the schemas, and the tables and views of one', async () => {
    const s = await session()
    const schemas = await engine.catalog.children(s, dbRef, { pos: 0, limit: 50 })
    expect(schemas.map((n) => n.label)).toEqual(['main'])
    const nodes = await engine.catalog.children(s, mainRef, { pos: 0, limit: 50 })
    const names = nodes.map((n) => `${n.kind}:${n.label}`)
    expect(names).toEqual(
      expect.arrayContaining([
        'table:author',
        'table:book',
        'table:loose',
        'table:strict_t',
        'view:titles',
        'table:notes',
      ]),
    )
    // the tables SQLite keeps for itself and those behind a virtual table are not the user's
    expect(names.some((n) => /sqlite_|notes_/.test(n))).toBe(false)
  })

  it('shows temporary objects under their own schema once there are some', async () => {
    const s = await session()
    await run(s, 'CREATE TEMP TABLE scratch (x)')
    const schemas = await engine.catalog.children(s, dbRef, { pos: 0, limit: 50 })
    expect(schemas.map((n) => n.label)).toEqual(['main', 'temp'])
    const d = await engine.catalog.describe(
      s,
      ref(1, ['database', DB], ['schema', 'temp'], ['table', 'scratch']),
    )
    expect(d.fields.map((f) => f.path[0])).toEqual(['x'])
  })

  it('describes a rowid table', async () => {
    const s = await session()
    const d = await engine.catalog.describe(s, t('author'))
    expect(d.kind).toBe('table')
    expect(d.fields.map((f) => [f.path[0], f.nativeType, f.rep, f.nullable])).toEqual([
      ['id', 'INTEGER', 'integer', false],
      ['name', 'TEXT', 'text', false],
      ['born', 'INT', 'integer', true],
    ])
    expect(d.fields[0]?.identity).toBe('by-default')
    expect(d.fields[0]?.native).toMatchObject({ primaryKey: 1, autoincrement: true })
    expect(d.fields[1]?.native).toMatchObject({ collation: 'NOCASE' })
    expect(d.keys).toEqual([expect.objectContaining({ primary: true, fields: [['id']] })])
    expect(d.checks).toEqual([
      { name: null, expression: 'born > 0' },
      { name: 'name_given', expression: 'length(name) > 0' },
    ])
    const lower = d.indexes.find((i) => i.name === 'author_lower')
    expect(lower?.fields).toEqual([null, ['born']])
    expect(lower?.native).toMatchObject({ origin: 'c', descending: ['born'] })
    expect(d.referencedBy).toEqual([
      expect.objectContaining({ fields: [['author_id']], targetFields: [['id']], source: t('book') }),
    ])
    expect(d.native).toMatchObject({
      withoutRowid: false,
      strict: false,
      identity: 'alias',
      autoincrement: true,
    })
    expect(d.rowEstimate).toBeNull()
  })

  it('describes a WITHOUT ROWID table with generated columns, a deferred reference and a trigger', async () => {
    const s = await session()
    const d = await engine.catalog.describe(s, t('book'))
    expect(d.native).toMatchObject({ withoutRowid: true, identity: 'key' })
    expect(d.keys.find((k) => k.primary)?.fields).toEqual([['isbn'], ['edition']])
    const words = d.fields.find((f) => f.path[0] === 'words')
    expect(words).toMatchObject({
      generated: true,
      generatedKind: 'virtual',
      generationExpression: 'pages * 250',
    })
    const label = d.fields.find((f) => f.path[0] === 'label')
    expect(label).toMatchObject({
      generated: true,
      generatedKind: 'stored',
      generationExpression: "isbn || '/' || edition",
    })
    expect(d.fields.find((f) => f.path[0] === 'pages')?.default).toBe('100')
    expect(d.relations).toEqual([
      expect.objectContaining({
        fields: [['author_id']],
        target: t('author'),
        targetFields: [['id']],
        onDelete: 'CASCADE',
        deferrable: 'deferred',
      }),
    ])
    const title = d.indexes.find((i) => i.name === 'book_title')
    expect(title).toMatchObject({ unique: true, fields: [['title']] })
    expect(title?.native).toMatchObject({ partial: true, predicate: 'title IS NOT NULL' })
    expect(d.triggers).toEqual([
      expect.objectContaining({
        name: 'book_touch',
        timing: 'after',
        events: ['update'],
        native: { columns: ['title'] },
      }),
    ])
  })

  it('describes strict tables, views and virtual tables', async () => {
    const s = await session()
    expect((await engine.catalog.describe(s, t('strict_t'))).native).toMatchObject({ strict: true })
    const view = await engine.catalog.describe(
      s,
      ref(1, ['database', DB], ['schema', 'main'], ['view', 'titles']),
    )
    expect(view.kind).toBe('view')
    expect(view.fields.map((f) => f.path[0])).toEqual(['title', 'name'])
    // its records are read only; its definition has a form
    expect(view.features).toEqual(['browse', 'alter', 'rename', 'drop'])
    const virtual = await engine.catalog.describe(s, t('notes'))
    expect(virtual.native).toMatchObject({ virtual: true, identity: 'none' })
    // browsed only: no row can be added, changed or removed through the pages
    expect(virtual.features).toEqual(['browse'])
    expect(virtual.fields.map((f) => f.path[0])).toEqual(['body'])
  })

  it('writes the terms of an expression index as they were declared', async () => {
    const s = await session()
    const d = await engine.catalog.describe(s, t('author'))
    const index = d.indexes.find((i) => i.name === 'author_lower')
    expect(index?.fields).toEqual([null, ['born']])
    expect(index?.native).toMatchObject({ terms: ['lower(name)', 'born DESC'], predicate: null })
  })

  it('summarises a database: the file and its header', async () => {
    const s = await session()
    const summary = await engine.catalog.summary?.(s, dbRef)
    expect(summary).toMatchObject({ kind: 'database', label: DB, facts: { encoding: 'UTF-8' } })
    expect(summary?.facts.native).toMatchObject({
      path: ws.path(DB),
      readOnly: false,
      journalMode: 'wal',
      encoding: 'UTF-8',
      userVersion: 0,
      autoVacuum: 'none',
    })
    expect(summary?.facts.native?.pageSize).toBeGreaterThan(0)
    expect(Number(summary?.facts.bytes)).toBeGreaterThan(0)
    // the other levels answer as the scope did before there was a summary
    expect(await engine.catalog.summary?.(s, t('author'))).toMatchObject({ kind: 'table', label: 'author' })
    expect(await engine.catalog.summary?.(s, mainRef)).toMatchObject({ kind: 'schema', label: 'main' })
    await expect(engine.catalog.summary?.(s, t('nobody'))).rejects.toMatchObject({ kind: 'not-found' })
  })

  it('finds objects by name and says what does not exist', async () => {
    const s = await session()
    const found = await engine.catalog.search(s, dbRef, { text: 'auth', limit: 20 })
    expect(found.map((n) => n.label)).toContain('author')
    expect(await engine.catalog.exists(s, t('author'))).toBe(true)
    expect(await engine.catalog.exists(s, t('nobody'))).toBe(false)
    await expect(engine.catalog.describe(s, t('nobody'))).rejects.toMatchObject({ kind: 'not-found' })
    await expect(
      engine.catalog.describe(s, ref(1, ['database', 'other.db'], ['schema', 'main'], ['table', 'author'])),
    ).rejects.toMatchObject({ kind: 'not-found' })
  })
})

describe('record identity', () => {
  it('addresses a record of an INTEGER PRIMARY KEY table by its rowid', async () => {
    const s = await session()
    const made = await insert(s, 'author', { name: 'Barbara', born: '1939' })
    expect(made.error).toBeUndefined()
    expect((made.record?.values as Cell[])[1]).toBe('Barbara')
    const id = made.id as RecordId
    const changed = await update(s, 'author', id, { born: '1940' })
    expect(changed.affected).toBe(1)
    expect(changed.id).toEqual(id)
    expect(((await engine.data.get(s, t('author'), id))?.values as Cell[])[2]).toBe('1940')
    expect((await remove(s, 'author', id)).affected).toBe(1)
    expect(await engine.data.get(s, t('author'), id)).toBeNull()
  })

  it('addresses a record of a WITHOUT ROWID table by its key, and follows the key', async () => {
    const s = await session()
    const made = await insert(s, 'book', { isbn: '333', edition: '1', title: 'Tables' })
    const row = made.record?.values as Cell[]
    // generated columns are read and never written
    expect(row.slice(4)).toEqual(['100', '25000', '333/1'])
    const moved = await update(s, 'book', made.id as RecordId, { edition: '2' })
    expect(moved.id).not.toEqual(made.id)
    expect((moved.record?.values as Cell[])[6]).toBe('333/2')
    expect(await engine.data.get(s, t('book'), made.id as RecordId)).toBeNull()
    await expect(update(s, 'book', moved.id as RecordId, { words: '1' })).rejects.toMatchObject({
      kind: 'invalid-value',
    })
    expect((await remove(s, 'book', moved.id as RecordId)).affected).toBe(1)
  })

  it('tells twins apart by their rowid', async () => {
    const s = await session()
    await run(
      s,
      "DELETE FROM loose; INSERT INTO loose VALUES (1, 'same', NULL), (1, 'same', NULL), (1, 'same', NULL)",
    )
    const before = await page(s, 'loose')
    expect(before.records).toHaveLength(3)
    const ids = before.records.map((r) => r.id as RecordId)
    expect(new Set(ids.map((i) => JSON.stringify(i))).size).toBe(3)
    const changed = await update(s, 'loose', ids[1] as RecordId, { x: 'second' })
    expect(changed.affected).toBe(1)
    expect((await run(s, 'SELECT x FROM loose ORDER BY rowid')).rows).toEqual([
      ['same'],
      ['second'],
      ['same'],
    ])
    expect((await remove(s, 'loose', ids[2] as RecordId)).affected).toBe(1)
    expect((await run(s, 'SELECT count(*) FROM loose')).rows).toEqual([['2']])
  })

  it("does not take the record that got a deleted record's rowid for it", async () => {
    const s = await session()
    await run(s, "DELETE FROM loose; INSERT INTO loose VALUES (1, 'first', NULL), (2, 'last', NULL)")
    const last = (await page(s, 'loose')).records[1]?.id as RecordId
    // the highest rowid is given again once its record is gone
    await run(s, "DELETE FROM loose WHERE x = 'last'; INSERT INTO loose VALUES (3, 'newcomer', NULL)")
    expect((await run(s, 'SELECT rowid FROM loose ORDER BY rowid')).rows).toEqual([['1'], ['2']])
    const stale = await update(s, 'loose', last, { x: 'overwritten' })
    expect(stale.error?.kind).toBe('conflict')
    expect(await engine.data.get(s, t('loose'), last)).toBeNull()
    expect((await run(s, 'SELECT x FROM loose WHERE n = 3')).rows).toEqual([['newcomer']])
  })

  it('does not change a record that changed since it was read', async () => {
    const s = await session()
    await run(s, "DELETE FROM loose; INSERT INTO loose VALUES (1, 'mine', NULL)")
    const id = (await page(s, 'loose')).records[0]?.id as RecordId
    await run(s, "UPDATE loose SET x = 'theirs'")
    const refused = await update(s, 'loose', id, { n: '5' })
    expect(refused.error?.kind).toBe('conflict')
    // said with the refusal: the record is not what was read, which a client offers to read again
    expect(refused.stale).toBe(true)
    const kept = await remove(s, 'loose', id)
    expect(kept.error?.kind).toBe('conflict')
    expect(kept.stale).toBe(true)
  })

  it('does not call a change stale that failed for another reason', async () => {
    const s = await session()
    const ada = (await page(s, 'author')).records[0]?.id as RecordId
    const bad = await update(s, 'author', ada, { born: '-1' })
    expect(bad.error?.kind).toBe('constraint')
    expect(bad.stale).toBeUndefined()
  })

  it('uses the rowid where the primary key may be NULL', async () => {
    const s = await session()
    expect((await engine.catalog.describe(s, t('nullable_key'))).native).toMatchObject({ identity: 'row' })
    await run(
      s,
      "DELETE FROM nullable_key; INSERT INTO nullable_key VALUES (NULL, 'one'), (NULL, 'two'), ('k', 'three')",
    )
    const records = (await page(s, 'nullable_key')).records
    const two = records.find((r) => (r.values as Cell[])[1] === 'two')
    expect((await update(s, 'nullable_key', two?.id as RecordId, { v: 'TWO' })).affected).toBe(1)
    expect((await run(s, 'SELECT v FROM nullable_key ORDER BY rowid')).rows).toEqual([
      ['one'],
      ['TWO'],
      ['three'],
    ])
  })

  it('has no identity for the rows of a view', async () => {
    const s = await session()
    const p = await engine.data.browse(s, {
      container: ref(1, ['database', DB], ['schema', 'main'], ['view', 'titles']),
      filter: null,
      sort: [],
      page: { offset: 0, limit: 10 },
    })
    expect(p.records.length).toBeGreaterThan(0)
    expect(p.records.every((r) => r.id === null)).toBe(true)
  })
})

describe('typing', () => {
  it('shows the storage class of every cell of a loosely typed table', async () => {
    const s = await session()
    await run(
      s,
      `DELETE FROM loose; INSERT INTO loose VALUES
        (1, 'text', 1), (1.5, 2, 2.5), ('abc', x'00ff', 'word'), (x'0102', NULL, x'cafe'), (NULL, 3.0, NULL)`,
    )
    const rows = (await page(s, 'loose')).records.map((r) => r.values)
    expect(rows).toEqual([
      ['1', 'text', { t: 'integer', v: '1' }],
      [{ t: 'real', v: '1.5' }, '2', { t: 'real', v: '2.5' }],
      [{ t: 'text', v: 'abc' }, { b64: 'AP8=', bytes: 2 }, 'word'],
      [{ b64: 'AQI=', bytes: 2 }, null, { b64: 'yv4=', bytes: 2 }],
      [null, '3.0', null],
    ])
  })

  it('says which columns take a value of any storage class', async () => {
    const s = await session()
    const kinds = { tags: ['integer', 'real', 'text'], bytes: 'blob' }
    const loose = (await page(s, 'loose')).columns ?? []
    expect(loose.map((c) => c.valueKinds)).toEqual([kinds, kinds, kinds])
    // a STRICT table holds a column to its type, but for ANY
    const strict = (await page(s, 'strict_t')).columns ?? []
    expect(Object.fromEntries(strict.map((c) => [c.name, c.valueKinds]))).toEqual({
      id: undefined,
      n: undefined,
      r: undefined,
      x: undefined,
      b: undefined,
      a: kinds,
    })
    // a generated column is not written, the rows of a view are not changed
    const book = (await page(s, 'book')).columns ?? []
    expect(book.find((c) => c.name === 'words')?.valueKinds).toBeUndefined()
    expect(book.find((c) => c.name === 'title')?.valueKinds).toEqual(kinds)
    // the column that is the rowid is an integer and nothing else
    const author = (await page(s, 'author')).columns ?? []
    expect(author.find((c) => c.name === 'id')?.valueKinds).toBeUndefined()
    expect(author.find((c) => c.name === 'name')?.valueKinds).toEqual(kinds)
    const view = await engine.data.browse(s, {
      container: ref(1, ['database', DB], ['schema', 'main'], ['view', 'titles']),
      filter: null,
      sort: [],
      page: { offset: 0, limit: 10 },
    })
    expect((view.columns ?? []).every((c) => c.valueKinds === undefined)).toBe(true)
    const form = await engine.data.insertForm?.(s, t('strict_t'))
    expect(form?.fields.filter((f) => f.valueKinds !== undefined).map((f) => f.path)).toEqual([['a']])
    const looseForm = await engine.data.insertForm?.(s, t('loose'))
    expect(looseForm?.fields.every((f) => f.valueKinds !== undefined)).toBe(true)
  })

  it('stores what SQLite accepts, as SQLite would', async () => {
    const s = await session()
    await run(s, 'DELETE FROM loose')
    // plain text goes through the column's affinity (a column without a type has none and keeps
    // the text); a tagged value is stored as that class
    const a = await insert(s, 'loose', { n: '12', x: '12', anything: '12' })
    expect(a.record?.values).toEqual(['12', '12', '12'])
    const b = await insert(s, 'loose', {
      n: 'twelve',
      x: { t: 'integer', v: '12' },
      anything: { t: 'integer', v: '12' },
    })
    expect(b.record?.values).toEqual([{ t: 'text', v: 'twelve' }, '12', { t: 'integer', v: '12' }])
    const c = await insert(s, 'loose', {
      n: { t: 'real', v: '0.5' },
      x: null,
      anything: { b64: 'AAE=', bytes: 2 },
    })
    expect(c.record?.values).toEqual([{ t: 'real', v: '0.5' }, null, { b64: 'AAE=', bytes: 2 }])
    expect(
      (await run(s, 'SELECT typeof(n), typeof(x), typeof(anything) FROM loose ORDER BY rowid')).rows,
    ).toEqual([
      ['integer', 'text', 'text'],
      ['text', 'text', 'integer'],
      ['real', 'null', 'blob'],
    ])
  })

  it('keeps every 64-bit integer exact', async () => {
    const s = await session()
    await run(s, 'DELETE FROM loose')
    for (const n of ['9007199254740993', '9223372036854775807', '-9223372036854775808']) {
      const made = await insert(s, 'loose', { n })
      expect((made.record?.values as Cell[])[0]).toBe(n)
    }
    expect((await run(s, 'SELECT n, n + 0, typeof(n) FROM loose ORDER BY n DESC LIMIT 1')).rows).toEqual([
      ['9223372036854775807', '9223372036854775807', 'integer'],
    ])
    // one more than fits becomes a real, as in SQLite itself
    const over = await insert(s, 'loose', { n: '9223372036854775808' })
    expect((over.record?.values as Cell[])[0]).toEqual({ t: 'real', v: '9223372036854776000.0' })
    expect((await run(s, 'SELECT 9007199254740993, 1e300 * 1e300, 0.1 + 0.2, 2.0')).rows).toEqual([
      ['9007199254740993', 'Inf', '0.30000000000000004', '2.0'],
    ])
  })

  it('lets a STRICT table refuse', async () => {
    const s = await session()
    const ok = await insert(s, 'strict_t', {
      n: '7',
      r: '1',
      x: 'seven',
      b: { b64: 'AA==', bytes: 1 },
      a: { t: 'integer', v: '1' },
    })
    expect(ok.error).toBeUndefined()
    expect(ok.record?.values).toEqual([
      expect.any(String),
      '7',
      '1.0',
      'seven',
      { b64: 'AA==', bytes: 1 },
      { t: 'integer', v: '1' },
    ])
    const bad = await insert(s, 'strict_t', { n: 'seven' })
    expect(bad.error?.kind).toBe('invalid-value')
    const missing = await insert(s, 'strict_t', { r: '1' })
    expect(missing.error?.kind).toBe('constraint')
    expect((await run(s, "INSERT INTO strict_t (n, b) VALUES (1, 'text')")).error?.kind).toBe('invalid-value')
    expect((await run(s, 'SELECT count(*) FROM strict_t')).rows).toEqual([['1']])
  })

  it('reports constraint failures as such', async () => {
    const s = await session()
    expect((await insert(s, 'author', { name: '' })).error?.kind).toBe('constraint')
    expect((await insert(s, 'author', { name: 'X', born: '-1' })).error?.kind).toBe('constraint')
    expect((await insert(s, 'book', { isbn: '111', edition: '1' })).error?.kind).toBe('constraint')
    // a deferred reference is checked when the change set ends
    const orphan = await insert(s, 'book', { isbn: '999', edition: '1', author_id: '4242' })
    expect(orphan.error?.kind).toBe('constraint')
    expect(s.transaction).toBe('idle')
    expect((await run(s, "SELECT count(*) FROM book WHERE isbn = '999'")).rows).toEqual([['0']])
    const trigger = await run(s, "UPDATE book SET title = '' WHERE isbn = '222'")
    expect(trigger.error).toMatchObject({
      kind: 'constraint',
      message: expect.stringContaining('a title; please'),
    })
  })
})

describe('locks', () => {
  it('reports a lock held by another connection as busy, and works once it is gone', async () => {
    const s = await session()
    const other = new DatabaseSync(ws.path(DB))
    other.exec('BEGIN IMMEDIATE')
    try {
      // readers go on under WAL
      expect((await run(s, 'SELECT count(*) FROM author')).error).toBeNull()
      const started = Date.now()
      const blocked = await run(s, "INSERT INTO loose VALUES (0, 'blocked', NULL)")
      expect(blocked.error?.kind).toBe('busy')
      expect(Date.now() - started).toBeGreaterThanOrEqual(100)
      const viaPort = await insert(s, 'loose', { n: '0' })
      expect(viaPort.error?.kind).toBe('busy')
    } finally {
      other.exec('ROLLBACK')
      other.close()
    }
    expect((await run(s, "INSERT INTO loose VALUES (0, 'free', NULL)")).error).toBeNull()
  })

  it('works on a database in WAL mode and on one with a rollback journal', async () => {
    const s = await session()
    expect((await run(s, 'PRAGMA journal_mode')).rows).toEqual([['wal']])
    expect(existsSync(ws.path(`${DB}-wal`))).toBe(true)
    script(ws.path('journal.db'), 'PRAGMA journal_mode = DELETE', 'CREATE TABLE j (x)')
    const j = await engine.connector.openDedicated(request(SERVER, inDatabase('journal.db')))
    opened.push(j)
    expect((await run(j, 'PRAGMA journal_mode')).rows).toEqual([['delete']])
    expect((await run(j, 'INSERT INTO j VALUES (1)')).error).toBeNull()
    const holder = new DatabaseSync(ws.path('journal.db'))
    holder.exec('BEGIN EXCLUSIVE')
    try {
      // without WAL a writer keeps readers out too
      expect((await run(j, 'SELECT * FROM j')).error?.kind).toBe('busy')
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
    expect((await run(j, 'SELECT * FROM j')).rows).toEqual([['1']])
  })

  it('enforces foreign keys unless the server says otherwise', async () => {
    const s = await session()
    expect((await run(s, 'PRAGMA foreign_keys')).rows).toEqual([['1']])
    const off = await engine.connector.openDedicated(
      request(serverOf(ws.root, { foreign_keys: false }), inDatabase(DB)),
    )
    opened.push(off)
    expect((await run(off, 'PRAGMA foreign_keys')).rows).toEqual([['0']])
  })
})

describe('sessions', () => {
  it('keeps a transaction open across statements and reports it', async () => {
    const s = await session()
    expect(s.transaction).toBe('idle')
    await run(s, 'BEGIN')
    expect(s.transaction).toBe('open')
    await run(s, "INSERT INTO author (name) VALUES ('Temporary')")
    // a failed statement leaves the transaction as it was
    expect((await run(s, 'SELEC 1')).error?.kind).toBe('syntax')
    expect(s.transaction).toBe('open')
    // a change set inside it is undone with it
    const made = await insert(s, 'author', { name: 'Also temporary' })
    expect(made.error).toBeUndefined()
    expect(s.transaction).toBe('open')
    await run(s, 'ROLLBACK')
    expect(s.transaction).toBe('idle')
    expect((await run(s, "SELECT count(*) FROM author WHERE name LIKE '%temporary'")).rows).toEqual([['0']])
  })

  it('undoes a whole change set when one change fails', async () => {
    const s = await session()
    const r = await engine.data.apply(s, {
      container: t('author'),
      changes: [
        { op: 'insert', values: set({ name: 'Kept?' }) },
        { op: 'insert', values: set({ name: '' }) },
      ],
    })
    expect(r.atomicity).toBe('all')
    expect(r.results[1]?.error?.kind).toBe('constraint')
    expect((await run(s, "SELECT count(*) FROM author WHERE name = 'Kept?'")).rows).toEqual([['0']])
  })

  it('runs a script statement by statement, a trigger as one', async () => {
    const s = await session()
    const r = await run(
      s,
      `CREATE TABLE log (what TEXT);
       CREATE TRIGGER loose_log AFTER INSERT ON loose BEGIN
         INSERT INTO log VALUES ('insert');
         INSERT INTO log VALUES ('again');
       END;
       INSERT INTO loose (n) VALUES (99);
       SELECT what FROM log ORDER BY rowid;
       DROP TRIGGER loose_log; DROP TABLE log`,
    )
    expect(r.error).toBeNull()
    expect(
      r.items.filter((i) => i.kind === 'rows').flatMap((i) => (i.kind === 'rows' ? i.rows : [])),
    ).toEqual([['insert'], ['again']])
  })

  it('binds parameters with their kind', async () => {
    const s = await session()
    const r = await run(s, 'SELECT typeof(?), typeof(?), typeof(?), typeof(?), ?', [
      'text',
      { t: 'integer', v: '9007199254740993' },
      { t: 'real', v: '1.5' },
      { b64: 'AAE=', bytes: 2 },
      null,
    ])
    expect(r.rows).toEqual([['text', 'integer', 'real', 'blob', null]])
  })

  it('reuses an unused connection, and never one that ran user SQL', async () => {
    const first = await session(false, 'pooled')
    const pid = first.target.conn
    await engine.catalog.describe(first, t('author'))
    first.release()
    const second = await session(false, 'pooled')
    expect(second.target.conn).toBe(pid)
    await run(second, 'PRAGMA case_sensitive_like = ON')
    second.release()
    const third = await session(false, 'pooled')
    expect(third.target.conn).not.toBe(pid)
    // another login never gets a connection of this one
    third.release()
    const stranger = await session(false, 'someone-else')
    expect(stranger.target.conn).not.toBe(third.target.conn)
  })

  it('stops a statement that would not end, at the price of the session', async () => {
    const s = await session()
    const req = request(SERVER, inDatabase(DB))
    const started = Date.now()
    const running = run(
      s,
      'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n',
    )
    setTimeout(() => void engine.connector.cancel(req, s.target), 200)
    const r = await running
    expect(r.error?.kind).toBe('cancelled')
    expect(Date.now() - started).toBeLessThan(5000)
    expect(s.lost).toBe(true)
    // the file is whole and the next connection reads it
    const next = await session()
    expect((await run(next, 'PRAGMA integrity_check')).rows).toEqual([['ok']])
  })

  it('stops a long result between rows and keeps the session', async () => {
    const s = await session()
    const req = request(SERVER, inDatabase(DB))
    const running = run(s, 'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT x FROM n')
    setTimeout(() => void engine.connector.cancel(req, s.target), 100)
    const r = await running
    expect(r.error?.kind).toBe('cancelled')
    if (!s.lost) expect((await run(s, 'SELECT 1')).rows).toEqual([['1']])
  })

  it('does not stop a statement of another login', async () => {
    const s = await session()
    const running = run(
      s,
      'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 300000) SELECT count(*) FROM n',
    )
    await engine.connector.cancel(request(SERVER, inDatabase(DB), 'intruder'), s.target)
    expect((await running).rows).toEqual([['300000']])
  })
})

describe('definitions', () => {
  const definitions = () => {
    const port = engine.feature('definitions')
    if (port === null) throw new Error('no definitions port')
    return port
  }

  it('gives the statement of a table as it was written, then its indexes and triggers', async () => {
    const s = await session()
    const d = await definitions().definition(s, t('book'))
    const text = d.query.text
    expect(text.startsWith('CREATE TABLE book (')).toBe(true)
    expect(text).toContain('DEFERRABLE INITIALLY DEFERRED')
    expect(text.indexOf('CREATE UNIQUE INDEX book_title')).toBeGreaterThan(0)
    expect(text.indexOf('CREATE TRIGGER book_touch')).toBeGreaterThan(text.indexOf('CREATE UNIQUE INDEX'))
    expect(text).toContain("RAISE(ABORT, 'a title; please')")
    // comments of the statement are part of it
    expect((await definitions().definition(s, t('author'))).query.text).toContain('-- the name as printed')
  })

  it('recreates the schema in an empty database', async () => {
    const s = await session()
    const d = await definitions().definition(s, mainRef)
    expect(d.query.text).not.toMatch(/notes_(data|idx|content|docsize|config)/)
    script(ws.path('copy.db'), d.query.text)
    const schemaOf = (file: string) => {
      const db = new DatabaseSync(file)
      try {
        return db
          .prepare(
            "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
          )
          .all()
      } finally {
        db.close()
      }
    }
    expect(schemaOf(ws.path('copy.db'))).toEqual(schemaOf(ws.path(DB)))
  })

  const cli = process.env.BMA_SQLITE3 ?? 'sqlite3'
  const hasCli = spawnSync(cli, ['-version']).status === 0

  it.skipIf(!hasCli)('says what the sqlite3 shell says', async () => {
    const s = await session()
    const d = await definitions().definition(s, mainRef)
    const shell = spawnSync(cli, ['-readonly', ws.path(DB), '.schema --nosys'], { encoding: 'utf8' })
    expect(shell.status).toBe(0)
    // the shell prints the tables behind a virtual table (as writable_schema inserts) and
    // IF NOT EXISTS for them; the statements of the user's objects are the same text
    const mine = d.query.text
      .split('\n')
      .filter((l) => !/notes_/.test(l))
      .join('\n')
    const theirs = shell.stdout
      .split('\n')
      .filter((l) => !/notes_|writable_schema/.test(l))
      .join('\n')
      .trim()
    // the shell adds the column names of views and virtual tables as a comment after their statements
    const norm = (x: string) =>
      x
        .replace(/\n\/\* \w+\([^)]*\) \*\/;/g, ';')
        .replace(/\s+/g, ' ')
        .replace(/CREATE TABLE IF NOT EXISTS/g, 'CREATE TABLE')
        .trim()
    expect(norm(mine)).toBe(norm(theirs))
  })
})

describe('language port', () => {
  it('writes names and literals SQLite reads back', async () => {
    const lang = engine.feature('sqlLanguage')
    if (lang === null) throw new Error('no language port')
    const s = await session()
    const name = lang.quoteIdentifier('odd "name"')
    const literal = lang.quoteLiteral("it's", s)
    await run(s, `CREATE TEMP TABLE ${name} (v)`)
    await run(s, `INSERT INTO ${name} VALUES (${literal})`)
    expect((await run(s, `SELECT v FROM ${name}`)).rows).toEqual([["it's"]])
  })
})
