/**
 * Reading and changing rows beyond the conformance suite: identity columns, rowversion, computed
 * columns, tables with triggers, tables without a key, and changes inside an open transaction.
 */
import { type Cell, type Change, type EngineError, type ObjectRef, ref } from '@bettermyadmin/engine-api'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MSSQL_TSQL, type MssqlSession } from '../../src/server/index.ts'
import { admin, adminRows, dropDatabase, freshDatabase, harness, named } from './support.ts'

const DB = named('data')
const h = harness(DB)
const { data } = h.engine
const table = (name: string): ObjectRef => ref(1, ['database', DB], ['schema', 'dbo'], ['table', name])
const set = (field: string, value: Cell) => ({ field: [field], value })
const page = { offset: 0, limit: 100 }
const browse = (s: MssqlSession, name: string, extra: object = {}) =>
  data.browse(s, { container: table(name), filter: null, sort: [], page, ...extra })
const apply = (s: MssqlSession, name: string, changes: Change[], returning = true) =>
  data.apply(s, { container: table(name), changes }, { returning })
const vals = (r: { values: unknown } | null | undefined): Cell[] => (r?.values ?? []) as Cell[]
const errorsOf = (r: { results: { error?: EngineError }[] }) => r.results.map((x) => x.error?.kind ?? null)

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    DB,
    `CREATE TABLE dbo.item (
       id int IDENTITY(1, 1) PRIMARY KEY,
       name nvarchar(50) NOT NULL,
       qty int NOT NULL DEFAULT (1),
       price decimal(10,2) NULL,
       total AS (qty * price),
       label AS (UPPER(name)) PERSISTED,
       rv rowversion
     )`,
    'CREATE TABLE dbo.audit (n int IDENTITY PRIMARY KEY, what nvarchar(20), item_id int)',
    `CREATE TRIGGER dbo.item_audit ON dbo.item AFTER INSERT, UPDATE, DELETE AS
     BEGIN
       SET NOCOUNT ON
       INSERT dbo.audit (what, item_id) SELECT 'in', id FROM inserted
       INSERT dbo.audit (what, item_id) SELECT 'out', id FROM deleted
     END`,
    'CREATE TABLE dbo.keyless (a nvarchar(20) NULL, b int NULL, c varchar(10) NULL, x xml NULL)',
    'CREATE TABLE dbo.plain (id int PRIMARY KEY, note nvarchar(max) NULL)',
    'CREATE VIEW dbo.item_names AS SELECT id, name FROM dbo.item',
  )
})
beforeEach(async () => {
  await admin(
    DB,
    'DELETE dbo.item; DELETE dbo.audit; DELETE dbo.keyless; DELETE dbo.plain',
    "SET IDENTITY_INSERT dbo.item ON; INSERT dbo.item (id, name, qty, price) VALUES (1, N'bolt', 3, 0.25), (2, N'nut', 10, NULL); SET IDENTITY_INSERT dbo.item OFF",
    "DBCC CHECKIDENT ('dbo.item', RESEED, 2) WITH NO_INFOMSGS",
    'DELETE dbo.audit',
  )
})
afterAll(async () => {
  await h.close()
  await dropDatabase(DB)
})

describe('identity columns', () => {
  it('lets the server number an insert and gives the number back', async () => {
    await h.using(async (s) => {
      const r = await apply(s, 'item', [
        { op: 'insert', values: [set('name', 'washer'), set('price', '1.5')] },
      ])
      expect(errorsOf(r)).toEqual([null])
      expect(r.results[0]?.affected).toBe(1)
      const rec = r.results[0]?.record
      expect(vals(rec).slice(0, 6)).toEqual(['3', 'washer', '1', '1.50', '1.50', 'WASHER'])
      expect(rec?.version).toMatch(/^0x[0-9A-F]{16}$/)
      expect(await data.get(s, table('item'), r.results[0]?.id as string)).toMatchObject({
        values: rec?.values,
      })
    })
  })

  it('refuses a value for the number unless the insert asks for it', async () => {
    await h.using(async (s) => {
      const refused = await apply(s, 'item', [
        { op: 'insert', values: [set('id', '50'), set('name', 'x')] },
      ]).then(
        () => null,
        (e) => h.engine.connector.normaliseError(e),
      )
      expect(refused).toMatchObject({ kind: 'invalid-value' })
      expect(refused?.message).toMatch(/numbered by the server/)

      const r = await apply(s, 'item', [
        { op: 'insert', explicitIdentity: true, values: [set('id', '50'), set('name', 'fifty')] },
      ])
      expect(errorsOf(r)).toEqual([null])
      expect(vals(r.results[0]?.record).slice(0, 2)).toEqual(['50', 'fifty'])
      expect(r.executed[0]?.text).toMatch(/SET IDENTITY_INSERT .* ON[\s\S]*SET IDENTITY_INSERT .* OFF/)
      // the switch is off again: the next insert is numbered by the server, after the given one
      const next = await apply(s, 'item', [{ op: 'insert', values: [set('name', 'after')] }])
      expect(vals(next.results[0]?.record)[0]).toBe('51')
      // and it is off for the session too, also when the insert failed
      const dup = await apply(s, 'item', [
        { op: 'insert', explicitIdentity: true, values: [set('id', '50'), set('name', 'again')] },
      ])
      expect(errorsOf(dup)).toEqual(['constraint'])
      const other = await data.apply(s, {
        container: table('audit'),
        changes: [{ op: 'insert', explicitIdentity: true, values: [set('n', '900'), set('what', 'x')] }],
      })
      expect(errorsOf(other)).toEqual([null])
    })
  })

  it('never lets an update set the number', async () => {
    await h.using(async (s) => {
      const first = (await browse(s, 'item')).records[0]
      const e = await apply(s, 'item', [
        { op: 'update', id: first?.id as string, set: [set('id', '9')] },
      ]).then(
        () => null,
        (x) => h.engine.connector.normaliseError(x),
      )
      expect(e).toMatchObject({ kind: 'invalid-value' })
    })
  })

  it('says in the insert form which fields the server fills', async () => {
    await h.using(async (s) => {
      const form = await data.insertForm(s, table('item'))
      expect(form.fields.map((f) => [f.path[0], f.identity, f.generated, f.initial, f.editable])).toEqual([
        ['id', 'on-request', false, 'default', true],
        ['name', null, false, 'value', true],
        ['qty', null, false, 'default', true],
        ['price', null, false, 'null', true],
        ['total', null, true, 'default', false],
        ['label', null, true, 'default', false],
        ['rv', null, true, 'default', false],
      ])
    })
  })
})

describe('computed columns and rowversion', () => {
  it('reads them and refuses to write them', async () => {
    await h.using(async (s) => {
      const p = await browse(s, 'item')
      expect(p.records.map((r) => vals(r).slice(0, 6))).toEqual([
        ['1', 'bolt', '3', '0.25', '0.75', 'BOLT'],
        ['2', 'nut', '10', null, null, 'NUT'],
      ])
      expect(p.columns?.find((c) => c.name === 'rv')).toMatchObject({ rep: 'bytes' })
      for (const field of ['total', 'label', 'rv']) {
        const e = await apply(s, 'item', [
          { op: 'update', id: p.records[0]?.id as string, set: [set(field, '1')] },
        ]).then(
          () => null,
          (x) => h.engine.connector.normaliseError(x),
        )
        expect(e, field).toMatchObject({ kind: 'invalid-value' })
        expect(e?.message).toMatch(/computed by the server/)
      }
    })
  })

  it('gives the recomputed values and the new version back after an update', async () => {
    await h.using(async (s) => {
      const before = (await browse(s, 'item')).records[0]
      const r = await apply(s, 'item', [
        { op: 'update', id: before?.id as string, set: [set('qty', '4'), set('name', 'screw')] },
      ])
      expect(errorsOf(r)).toEqual([null])
      const rec = r.results[0]?.record
      expect(vals(rec).slice(0, 6)).toEqual(['1', 'screw', '4', '0.25', '1.00', 'SCREW'])
      expect(rec?.version).toMatch(/^0x[0-9A-F]{16}$/)
      expect(rec?.version).not.toBe(before?.version)
      expect(BigInt(rec?.version as string)).toBeGreaterThan(BigInt(before?.version as string))
    })
  })

  it('changes a record only as it was read when the change carries its version', async () => {
    await h.using(async (s) => {
      const read = (await browse(s, 'item')).records[0]
      expect(read?.version).toMatch(/^0x[0-9A-F]{16}$/)
      // someone else changes the row
      await admin(DB, 'UPDATE dbo.item SET qty = 99 WHERE id = 1')
      const stale = await apply(s, 'item', [
        { op: 'update', id: read?.id as string, version: read?.version as string, set: [set('qty', '5')] },
      ])
      expect(errorsOf(stale)).toEqual(['conflict'])
      expect(stale.results[0]?.error?.message).toMatch(/changed or removed after it was read/)
      expect(await adminRows(DB, 'SELECT qty FROM dbo.item WHERE id = 1')).toEqual([['99']])
      const staleDelete = await apply(s, 'item', [
        { op: 'delete', id: read?.id as string, version: read?.version as string },
      ])
      expect(errorsOf(staleDelete)).toEqual(['conflict'])
      expect(await adminRows(DB, 'SELECT COUNT(*) FROM dbo.item')).toEqual([['2']])

      // with the version as it is now, both go through
      const fresh = await data.get(s, table('item'), read?.id as string)
      const ok = await apply(s, 'item', [
        { op: 'update', id: read?.id as string, version: fresh?.version as string, set: [set('qty', '5')] },
      ])
      expect(errorsOf(ok)).toEqual([null])
      const gone = await apply(s, 'item', [
        { op: 'delete', id: read?.id as string, version: ok.results[0]?.record?.version as string },
      ])
      expect(errorsOf(gone)).toEqual([null])
      // without a version the last writer wins, as before
      const second = (await browse(s, 'item')).records[0]
      await admin(DB, 'UPDATE dbo.item SET qty = 77 WHERE id = 2')
      expect(
        errorsOf(
          await apply(s, 'item', [{ op: 'update', id: second?.id as string, set: [set('qty', '6')] }]),
        ),
      ).toEqual([null])
    })
  })

  it('refuses a version that is not one, and a version for a table that keeps none', async () => {
    await h.using(async (s) => {
      const read = (await browse(s, 'item')).records[0]
      const fail = (name: string, change: Change) =>
        apply(s, name, [change]).then(
          () => null,
          (x) => h.engine.connector.normaliseError(x),
        )
      expect(
        await fail('item', {
          op: 'update',
          id: read?.id as string,
          version: "0x00' OR 1=1 --",
          set: [set('qty', '5')],
        }),
      ).toMatchObject({ kind: 'invalid-value' })
      await admin(DB, "INSERT dbo.plain VALUES (1, N'a')")
      const plain = (await browse(s, 'plain')).records[0]
      expect(plain?.version).toBeUndefined()
      expect(
        await fail('plain', { op: 'delete', id: plain?.id as string, version: '0x0000000000000001' }),
      ).toMatchObject({ kind: 'invalid-value' })
    })
  })
})

describe('a table with triggers', () => {
  it('gives the changed record back and lets the triggers run', async () => {
    await h.using(async (s) => {
      const ins = await apply(s, 'item', [{ op: 'insert', values: [set('name', 'pin')] }])
      const id = ins.results[0]?.id as string
      const upd = await apply(s, 'item', [{ op: 'update', id, set: [set('qty', '2')] }])
      const del = await apply(s, 'item', [{ op: 'delete', id }])
      expect([...errorsOf(ins), ...errorsOf(upd), ...errorsOf(del)]).toEqual([null, null, null])
      expect(vals(ins.results[0]?.record).slice(0, 3)).toEqual(['3', 'pin', '1'])
      expect(vals(upd.results[0]?.record).slice(0, 3)).toEqual(['3', 'pin', '2'])
      expect(del.results[0]).toMatchObject({ affected: 1 })
      expect(await adminRows(DB, 'SELECT what, item_id FROM dbo.audit ORDER BY n')).toEqual([
        ['in', '3'],
        ['in', '3'],
        ['out', '3'],
        ['out', '3'],
      ])
    })
  })
})

describe('a table without a key', () => {
  beforeEach(async () => {
    await admin(
      DB,
      "INSERT dbo.keyless (a, b, c) VALUES (N'twin', 1, 'x'), (N'twin', 1, 'x'), (N'Twin', 1, 'x'), (N'twin ', 1, 'x'), (N'twin', NULL, 'x'), (NULL, NULL, NULL)",
    )
  })

  it('addresses a record by all it holds, and says the order is not one to rely on', async () => {
    await h.using(async (s) => {
      const p = await browse(s, 'keyless')
      expect(p.unstableOrder).toBe(true)
      expect(p.records).toHaveLength(6)
      for (const r of p.records) expect(r.id).not.toBeNull()
      // the two twins have the same identity; every other record its own
      expect(new Set(p.records.map((r) => r.id)).size).toBe(5)
      const sorted = await browse(s, 'keyless', { sort: [{ field: ['a'], dir: 'asc' }] })
      expect(sorted.unstableOrder).toBeUndefined()
    })
  })

  it('changes one of two twins, and exactly the record that was read', async () => {
    await h.using(async (s) => {
      const find = async (a: string | null, b: string | null) =>
        (await browse(s, 'keyless')).records.find(
          (r) => (r.values as Cell[])[0] === a && (r.values as Cell[])[1] === b,
        )
      const twin = await find('twin', '1')
      const r = await apply(s, 'keyless', [{ op: 'update', id: twin?.id as string, set: [set('b', '2')] }])
      expect(errorsOf(r)).toEqual([null])
      expect(r.results[0]?.affected).toBe(1)
      // one twin changed; 'Twin' and 'twin ' (equal under the collation) did not
      const left = (
        await adminRows(DB, "SELECT a + '|' + CONVERT(varchar(10), b) FROM dbo.keyless WHERE b IS NOT NULL")
      )
        .map((x) => x[0])
        .sort()
      expect(left).toEqual(['Twin|1', 'twin |1', 'twin|1', 'twin|2'])
      const spaced = await find('twin ', '1')
      const del = await apply(s, 'keyless', [{ op: 'delete', id: spaced?.id as string }])
      expect(del.results[0]).toMatchObject({ affected: 1 })
      expect(
        await adminRows(DB, "SELECT COUNT(*) FROM dbo.keyless WHERE a = N'twin' AND DATALENGTH(a) = 10"),
      ).toEqual([['0']])
      expect(await adminRows(DB, 'SELECT COUNT(*) FROM dbo.keyless')).toEqual([['5']])

      // nulls are matched as nulls
      const nulls = await find(null, null)
      const upd = await apply(s, 'keyless', [
        { op: 'update', id: nulls?.id as string, set: [set('c', 'was null')] },
      ])
      expect(upd.results[0]?.affected).toBe(1)
      expect(
        await adminRows(DB, "SELECT COUNT(*) FROM dbo.keyless WHERE c = 'was null' AND a IS NULL"),
      ).toEqual([['1']])
    })
  })

  it('answers conflict when the record is no longer as it was read', async () => {
    await h.using(async (s) => {
      const rec = (await browse(s, 'keyless')).records.find((r) => (r.values as Cell[])[0] === 'Twin')
      await admin(DB, "UPDATE dbo.keyless SET b = 5 WHERE a COLLATE Latin1_General_100_BIN2 = N'Twin'")
      const r = await apply(s, 'keyless', [{ op: 'update', id: rec?.id as string, set: [set('c', 'late')] }])
      expect(errorsOf(r)).toEqual(['conflict'])
      expect(await adminRows(DB, "SELECT COUNT(*) FROM dbo.keyless WHERE c = 'late'")).toEqual([['0']])
    })
  })
})

describe('a view', () => {
  it('is read, and its records have no identity', async () => {
    await h.using(async (s) => {
      const p = await data.browse(s, {
        container: ref(1, ['database', DB], ['schema', 'dbo'], ['view', 'item_names']),
        filter: { field: ['name'], op: 'startsWith', value: 'b' },
        sort: [{ field: ['name'], dir: 'desc' }],
        page,
      })
      expect(p.records).toEqual([{ id: null, values: ['1', 'bolt'] }])
      expect(
        await data.count(s, {
          container: ref(1, ['database', DB], ['schema', 'dbo'], ['view', 'item_names']),
          filter: null,
        }),
      ).toEqual({
        value: 2,
        quality: 'exact',
      })
    })
  })
})

describe('change sets', () => {
  it('applies all of a set or none of it', async () => {
    await h.using(async (s) => {
      const r = await apply(s, 'plain', [
        { op: 'insert', values: [set('id', '1'), set('note', 'one')] },
        { op: 'insert', values: [set('id', '2'), set('note', 'two')] },
        { op: 'insert', values: [set('id', '1'), set('note', 'again')] },
        { op: 'insert', values: [set('id', '3'), set('note', 'three')] },
      ])
      expect(r.atomicity).toBe('all')
      expect(errorsOf(r)).toEqual([null, null, 'constraint', null])
      expect(r.results.map((x) => x.affected)).toEqual([0, 0, 0, 0])
      expect(r.results[2]?.error).toMatchObject({ code: '2627' })
      expect(r.executed).toHaveLength(3)
      expect(await adminRows(DB, 'SELECT COUNT(*) FROM dbo.plain')).toEqual([['0']])
      expect(s.transaction).toBe('idle')
    })
  })

  it('works inside a transaction the session has open, and leaves it open', async () => {
    const s = await h.dedicated()
    const run = async (text: string) => {
      for await (const _ of s.execute({ language: MSSQL_TSQL, text })) {
        // nothing
      }
    }
    try {
      await run("BEGIN TRANSACTION; INSERT dbo.plain VALUES (10, N'mine')")
      const ok = await apply(s, 'plain', [{ op: 'insert', values: [set('id', '11'), set('note', 'in')] }])
      expect(errorsOf(ok)).toEqual([null])
      expect(s.transaction).toBe('open')
      // a failing set undoes itself and nothing else of the transaction
      const bad = await apply(s, 'plain', [
        { op: 'insert', values: [set('id', '12'), set('note', 'lost')] },
        { op: 'insert', values: [set('id', '10'), set('note', 'dup')] },
      ])
      expect(errorsOf(bad)).toEqual([null, 'constraint'])
      expect(s.transaction).toBe('open')
      expect(await s.rows('SELECT id FROM dbo.plain ORDER BY id')).toEqual([['10'], ['11']])
      await run('ROLLBACK')
      expect(s.transaction).toBe('idle')
      expect(await adminRows(DB, 'SELECT COUNT(*) FROM dbo.plain')).toEqual([['0']])
    } finally {
      s.destroy()
    }
  })

  it('shows the statements of a set without running them', async () => {
    await h.using(async (s) => {
      const first = (await browse(s, 'item')).records[0]
      const queries = await data.preview(s, {
        container: table('item'),
        changes: [
          {
            op: 'insert',
            values: [set('name', "o'neil"), { field: ['qty'], value: null, useDefault: true }],
          },
          { op: 'update', id: first?.id as string, set: [set('price', '2')] },
          { op: 'delete', id: first?.id as string },
        ],
      })
      expect(queries).toHaveLength(3)
      for (const q of queries) expect(q.language).toBe(MSSQL_TSQL)
      expect(queries[0]?.text).toMatch(/INSERT INTO \[.*\]\.\[dbo\]\.\[item\]/)
      // values travel as parameters, never in the text
      expect(queries[0]?.text).not.toContain('neil')
      expect(queries[0]?.params).toEqual(["o'neil"])
      expect(queries[1]?.text).toMatch(/^.*UPDATE /s)
      expect(queries[2]?.text).toMatch(/DELETE /)
      expect(await adminRows(DB, 'SELECT COUNT(*) FROM dbo.item')).toEqual([['2']])
    })
  })

  it('fails the whole set before anything runs when an identity or a field is wrong', async () => {
    await h.using(async (s) => {
      const fail = (changes: Change[]) =>
        apply(s, 'plain', changes).then(
          () => null,
          (x) => h.engine.connector.normaliseError(x),
        )
      const good: Change = { op: 'insert', values: [set('id', '1')] }
      expect(await fail([good, { op: 'delete', id: 'not-an-id' }])).toMatchObject({ kind: 'other' })
      expect(await fail([good, { op: 'insert', values: [set('nope', '1')] }])).toMatchObject({
        kind: 'not-found',
      })
      expect(await adminRows(DB, 'SELECT COUNT(*) FROM dbo.plain')).toEqual([['0']])
    })
  })
})

describe('reading', () => {
  it('cuts long text between characters and says which fields were cut', async () => {
    await admin(
      DB,
      "INSERT dbo.plain VALUES (1, REPLICATE(CAST(N'ab𝄞' AS nvarchar(max)), 2000)), (2, N'short')",
    )
    await h.using(async (s) => {
      const p = await browse(s, 'plain', { truncate: 5 })
      expect(p.records[0]).toMatchObject({ values: ['1', 'ab𝄞ab'], truncated: [['note']] })
      expect(p.records[1]).toMatchObject({ values: ['2', 'short'] })
      expect(p.records[1]?.truncated).toBeUndefined()
      const whole = await data.get(s, table('plain'), p.records[0]?.id as string)
      expect(((whole?.values as Cell[])[1] as string).length).toBe(8000)
    })
  })

  it('counts exactly, by the statistics, or whichever fits', async () => {
    await h.using(async (s) => {
      const container = table('item')
      expect(await data.count(s, { container, filter: null, mode: 'exact' })).toEqual({
        value: 2,
        quality: 'exact',
      })
      expect(await data.count(s, { container, filter: null, mode: 'estimate' })).toEqual({
        value: 2,
        quality: 'estimated',
      })
      expect(await data.count(s, { container, filter: null })).toEqual({ value: 2, quality: 'exact' })
      expect(await data.count(s, { container, filter: null, exactLimit: 1 })).toEqual({
        value: 2,
        quality: 'estimated',
      })
      expect(
        await data.count(s, { container, filter: { field: ['price'], op: 'isNull' }, mode: 'estimate' }),
      ).toEqual({ value: 1, quality: 'exact' })
    })
  })

  it('pages, sorts, projects and filters with a raw condition', async () => {
    await admin(DB, "INSERT dbo.item (name, qty, price) VALUES (N'cog', 7, 3), (N'axle', 2, 40)")
    await h.using(async (s) => {
      const names = async (extra: object) =>
        (await browse(s, 'item', { projection: [['name']], ...extra })).records.map(
          (r) => (r.values as Cell[])[0],
        )
      expect(await names({})).toEqual(['bolt', 'nut', 'cog', 'axle'])
      expect(await names({ sort: [{ field: ['name'], dir: 'asc' }], page: { offset: 1, limit: 2 } })).toEqual(
        ['bolt', 'cog'],
      )
      expect(await names({ sort: [{ field: ['qty'], dir: 'desc' }] })).toEqual(['nut', 'cog', 'bolt', 'axle'])
      expect(
        await names({ filter: { raw: { language: MSSQL_TSQL, text: 'qty * price > 10 -- worth it' } } }),
      ).toEqual(['cog', 'axle'])
      expect(
        await names({
          filter: {
            and: [
              { raw: { language: MSSQL_TSQL, text: 'qty > 2' } },
              { field: ['name'], op: 'ne', value: 'cog' },
            ],
          },
        }),
      ).toEqual(['bolt', 'nut'])
      // a projected page still addresses its records and carries their versions
      const p = await browse(s, 'item', { projection: [['name']] })
      expect(p.columns?.map((c) => c.name)).toEqual(['name'])
      expect(p.records[0]?.id).not.toBeNull()
      expect(p.records[0]?.version).toMatch(/^0x/)
    })
  })
})
