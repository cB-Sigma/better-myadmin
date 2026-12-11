import type { Cell, Change, ObjectRef, RecordData, RecordId } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { decodeMysqlId } from '../../src/server/identity.ts'
import { MYSQL_EXACT_COUNT_LIMIT, MYSQL_SQL } from '../../src/server/index.ts'
import { type Harness, collect, dbScope, harness, lit, named, q, tableRef } from './support.ts'

/** The data port on what only the MySQL family has: its keys, its storage engines, its views. */
const DB = named('data')
let h: Harness
let s: Session
const at = (name: string) => `${q(DB)}.${q(name)}`
const page = { offset: 0, limit: 200 }
const cells = (r: RecordData | null | undefined) => r?.values as Cell[]

async function rows(container: ObjectRef, sort: string[] = []): Promise<RecordData[]> {
  const p = await h.engine.data.browse(s, {
    container,
    filter: null,
    sort: sort.map((f) => ({ field: [f], dir: 'asc' as const })),
    page,
  })
  return p.records
}
const apply = (container: ObjectRef, ...changes: Change[]) => h.engine.data.apply(s, { container, changes })
const preview = async (container: ObjectRef, ...changes: Change[]) =>
  (await h.engine.data.preview(s, { container, changes })).map((x) => x.text)
/** A value straight from the server, past the data port. */
async function scalar(sql: string): Promise<Cell | undefined> {
  const items = await collect(s.execute({ language: MYSQL_SQL, text: sql }))
  const set = items.find((i) => i.kind === 'rows')
  return set?.kind === 'rows' ? set.rows[0]?.[0] : undefined
}

beforeAll(async () => {
  h = harness()
  await h.run(`DROP DATABASE IF EXISTS ${q(DB)}`, `CREATE DATABASE ${q(DB)} DEFAULT CHARACTER SET utf8mb4`)
  s = await h.engine.connector.open(h.request(dbScope(DB)))
})
afterAll(async () => {
  s?.release()
  await h.run(`DROP DATABASE IF EXISTS ${q(DB)}`).catch(() => {})
  await h.close()
})

beforeEach(async () => {
  await h.run(
    `DROP VIEW IF EXISTS ${at('cheap')}, ${at('sums')}`,
    `DROP TABLE IF EXISTS ${at('goods')}, ${at('codes')}, ${at('nullable_key')}, ${at('notes')}, ${at('myisam')}`,
    `CREATE TABLE ${at('goods')} (
       id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, name VARCHAR(40) NOT NULL DEFAULT 'unnamed',
       price DECIMAL(8,2) NULL, body MEDIUMTEXT NULL, blobbed BLOB NULL,
       shout VARCHAR(40) GENERATED ALWAYS AS (UPPER(name)) STORED,
       changed TIMESTAMP(3) NULL DEFAULT NULL
     ) ENGINE=InnoDB COLLATE=utf8mb4_bin`,
    `INSERT INTO ${at('goods')} (name, price, body) VALUES ('pen', 1.50, 'ink'), ('ink', 12.00, NULL), ('desk', 250.00, REPEAT('wood ', 100))`,
    // no primary key: the unique key whose columns are all NOT NULL is the identity
    `CREATE TABLE ${at('codes')} (
       region CHAR(2) NOT NULL, code VARBINARY(4) NOT NULL, label VARCHAR(20) NULL, alt INT NULL,
       UNIQUE KEY wide (region, code, label), UNIQUE KEY narrow (region, code), UNIQUE KEY loose (alt)
     ) ENGINE=InnoDB`,
    `INSERT INTO ${at('codes')} VALUES ('eu', 0x00ff, 'first', 1), ('eu', 0x0100, 'second', NULL), ('us', 0x00ff, NULL, NULL)`,
    // a unique key with a nullable column addresses nothing: the whole row does
    `CREATE TABLE ${at('nullable_key')} (a INT NULL, f FLOAT NULL, b BIT(4) NULL, t TEXT NULL, UNIQUE KEY (a)) ENGINE=InnoDB`,
    `INSERT INTO ${at('nullable_key')} VALUES (1, 0.1, b'0101', 'one'), (NULL, 0.1, b'0101', 'one'), (NULL, NULL, NULL, NULL)`,
    `CREATE TABLE ${at('myisam')} (id INT NOT NULL PRIMARY KEY, v VARCHAR(10)) ENGINE=MyISAM`,
    `INSERT INTO ${at('myisam')} VALUES (1, 'a'), (2, 'b')`,
    `CREATE VIEW ${at('cheap')} AS SELECT id, name, price FROM ${at('goods')} WHERE price < 100`,
    `CREATE VIEW ${at('sums')} AS SELECT name, SUM(price) AS total FROM ${at('goods')} GROUP BY name`,
  )
})

describe('record identity', () => {
  it('is the primary key when there is one', async () => {
    const [pen] = await rows(tableRef(DB, 'goods'), ['id'])
    expect(decodeMysqlId(pen?.id as RecordId)).toEqual({ kind: 'key', values: [['s', '1']] })
    expect(await preview(tableRef(DB, 'goods'), { op: 'delete', id: pen?.id as RecordId })).toEqual([
      `DELETE FROM ${at('goods')} WHERE \`id\` = 1`,
    ])
  })

  it('is the narrowest unique key without NULLs when there is no primary key; bytes stay bytes', async () => {
    const all = await rows(tableRef(DB, 'codes'), ['region', 'code'])
    expect(all.map((r) => decodeMysqlId(r.id as RecordId))).toEqual([
      {
        kind: 'key',
        values: [
          ['s', 'eu'],
          ['x', '00ff'],
        ],
      },
      {
        kind: 'key',
        values: [
          ['s', 'eu'],
          ['x', '0100'],
        ],
      },
      {
        kind: 'key',
        values: [
          ['s', 'us'],
          ['x', '00ff'],
        ],
      },
    ])
    const res = await apply(tableRef(DB, 'codes'), {
      op: 'update',
      id: all[1]?.id as RecordId,
      set: [{ field: ['code'], value: { b64: Buffer.from([0, 39, 92, 0]).toString('base64'), bytes: 4 } }],
    })
    expect(res.results[0]?.error).toBeUndefined()
    expect(res.executed[0]?.text).toBe(
      `UPDATE ${at('codes')} SET \`code\` = 0x00275c00 WHERE \`region\` = 'eu' AND \`code\` = 0x0100`,
    )
    expect(decodeMysqlId(res.results[0]?.id as RecordId).values[1]).toEqual(['x', '00275c00'])
    expect(await scalar(`SELECT HEX(code) FROM ${at('codes')} WHERE label = 'second'`)).toBe('00275C00')
  })

  it('is the whole row where no key addresses it: one row changes, and only if it is as it was read', async () => {
    const table = tableRef(DB, 'nullable_key')
    const all = await rows(table)
    expect(all).toHaveLength(3)
    for (const r of all) expect(decodeMysqlId(r.id as RecordId).kind).toBe('row')
    const second = all.find((r) => cells(r)[0] === null && cells(r)[3] === 'one') as RecordData
    const [statement] = await preview(table, {
      op: 'update',
      id: second.id as RecordId,
      set: [{ field: ['t'], value: 'two' }],
    })
    // a FLOAT is compared as its text, a BIT as its number, long text by its digest
    expect(statement).toMatch(
      /`a` IS NULL AND CONCAT\(`f`\) = '0\.1' AND `b` = 5 AND MD5\(`t`\) = '[0-9a-f]{32}' LIMIT 1$/,
    )
    const res = await apply(table, {
      op: 'update',
      id: second.id as RecordId,
      set: [{ field: ['t'], value: 'two' }],
    })
    expect(res.results[0]).toMatchObject({ affected: 1 })
    expect(await scalar(`SELECT COUNT(*) FROM ${at('nullable_key')} WHERE t = 'two' AND a IS NULL`)).toBe('1')
    expect(await scalar(`SELECT COUNT(*) FROM ${at('nullable_key')} WHERE t = 'one'`)).toBe('1')
    // the identity of the row as it was no longer matches anything
    const stale = await apply(table, { op: 'delete', id: second.id as RecordId })
    expect(stale.results[0]?.error?.kind).toBe('conflict')
    const empty = all.find((r) => cells(r).every((c) => c === null)) as RecordData
    expect((await apply(table, { op: 'delete', id: empty.id as RecordId })).results[0]?.affected).toBe(1)
    expect(await scalar(`SELECT COUNT(*) FROM ${at('nullable_key')}`)).toBe('2')
  })

  it('addresses records of a view that can be written through, and none of one that cannot', async () => {
    const cheap = await rows(tableRef(DB, 'cheap', 'view'), ['id'])
    expect(cheap.map((r) => cells(r)[1])).toEqual(['pen', 'ink'])
    expect(decodeMysqlId(cheap[0]?.id as RecordId).kind).toBe('row')
    const res = await apply(tableRef(DB, 'cheap', 'view'), {
      op: 'update',
      id: cheap[0]?.id as RecordId,
      set: [{ field: ['price'], value: '2.25' }],
    })
    expect(res.results[0]?.error).toBeUndefined()
    expect(res.atomicity).toBe('each')
    expect(await scalar(`SELECT price FROM ${at('goods')} WHERE id = 1`)).toBe('2.25')
    const sums = await rows(tableRef(DB, 'sums', 'view'))
    expect(sums).toHaveLength(3)
    for (const r of sums) expect(r.id).toBeNull()
    // what the server refuses is its error, as a result
    const refused = await apply(tableRef(DB, 'sums', 'view'), {
      op: 'insert',
      values: [{ field: ['name'], value: 'x' }],
    })
    expect(refused.results[0]?.error).toMatchObject({
      engine: 'mysql',
      statement: expect.stringContaining('INSERT'),
    })
    expect(refused.results[0]?.affected).toBe(0)
  })
})

describe('apply', () => {
  const goods = tableRef(DB, 'goods')

  it('numbers an AUTO_INCREMENT column and returns the identity and the record as stored', async () => {
    const res = await h.engine.data.apply(
      s,
      { container: goods, changes: [{ op: 'insert', values: [{ field: ['price'], value: '3' }] }] },
      { returning: true },
    )
    expect(res.atomicity).toBe('all')
    expect(res.results[0]).toMatchObject({ affected: 1 })
    expect(decodeMysqlId(res.results[0]?.id as RecordId).values).toEqual([['s', '4']])
    // the defaults and the generated column are the server's
    expect(cells(res.results[0]?.record).slice(0, 3)).toEqual(['4', 'unnamed', '3.00'])
    expect(cells(res.results[0]?.record)[5]).toBe('UNNAMED')
  })

  it('applies functions of the vocabulary, defaults, and refuses a generated column', async () => {
    const [pen] = await rows(goods, ['id'])
    const res = await apply(goods, {
      op: 'update',
      id: pen?.id as RecordId,
      set: [
        { field: ['name'], value: 'pen', fn: 'UPPER' },
        { field: ['changed'], value: null, fn: 'NOW()' },
        { field: ['price'], value: null, useDefault: true },
      ],
    })
    expect(res.results[0]?.error).toBeUndefined()
    expect(res.executed[0]?.text).toBe(
      `UPDATE ${at('goods')} SET \`name\` = UPPER('pen'), \`changed\` = NOW(), \`price\` = DEFAULT WHERE \`id\` = 1`,
    )
    const after = cells(await h.engine.data.get(s, goods, pen?.id as RecordId))
    expect(after.slice(0, 3)).toEqual(['1', 'PEN', null])
    expect(after[6]).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/)
    await expect(
      apply(goods, { op: 'update', id: pen?.id as RecordId, set: [{ field: ['shout'], value: 'X' }] }),
    ).rejects.toThrow(/generated/i)
    await expect(
      apply(goods, {
        op: 'update',
        id: pen?.id as RecordId,
        set: [{ field: ['name'], value: 'x', fn: 'SLEEP' }],
      }),
    ).rejects.toThrow()
  })

  it('is all or nothing on a transactional table', async () => {
    const [pen] = await rows(goods, ['id'])
    const res = await apply(
      goods,
      { op: 'update', id: pen?.id as RecordId, set: [{ field: ['name'], value: 'changed' }] },
      { op: 'insert', values: [{ field: ['id'], value: '2' }] },
    )
    expect(res.atomicity).toBe('all')
    expect(res.results[1]?.error).toMatchObject({ kind: 'constraint', code: '1062' })
    expect(res.results[0]?.affected).toBe(0)
    expect(await scalar(`SELECT name FROM ${at('goods')} WHERE id = 1`)).toBe('pen')
    // the statements of the changes; the transaction around them is the port's own
    expect(res.executed.map((x) => x.text.split(' ')[0])).toEqual(['UPDATE', 'INSERT'])
  })

  it('says so when the storage engine cannot take a change back', async () => {
    const myisam = tableRef(DB, 'myisam')
    const [first] = await rows(myisam, ['id'])
    const res = await apply(
      myisam,
      { op: 'update', id: first?.id as RecordId, set: [{ field: ['v'], value: 'kept' }] },
      { op: 'insert', values: [{ field: ['id'], value: '2' }] },
      { op: 'insert', values: [{ field: ['id'], value: '9' }] },
    )
    expect(res.atomicity).toBe('each')
    expect(res.results.map((r) => r.error?.kind)).toEqual([undefined, 'constraint', undefined])
    expect(res.results.map((r) => r.affected)).toEqual([1, 0, 0])
    expect(await scalar(`SELECT v FROM ${at('myisam')} WHERE id = 1`)).toBe('kept')
    expect(await scalar(`SELECT COUNT(*) FROM ${at('myisam')}`)).toBe('2')
  })

  it('finds a record whose value is the one it is set to, and none that is gone', async () => {
    const [pen] = await rows(goods, ['id'])
    const same = await apply(goods, {
      op: 'update',
      id: pen?.id as RecordId,
      set: [{ field: ['name'], value: 'pen' }],
    })
    expect(same.results[0]).toMatchObject({ affected: 1 })
    expect(same.results[0]?.error).toBeUndefined()
    await h.run(`DELETE FROM ${at('goods')} WHERE id = 1`)
    const gone = await apply(goods, {
      op: 'update',
      id: pen?.id as RecordId,
      set: [{ field: ['name'], value: 'x' }],
    })
    expect(gone.results[0]?.error?.kind).toBe('conflict')
    expect(await h.engine.data.get(s, goods, pen?.id as RecordId)).toBeNull()
  })
})

describe('reading', () => {
  const goods = tableRef(DB, 'goods')

  it('cuts long text by characters and long binary by bytes, and marks only what it cut', async () => {
    await h.run(
      `UPDATE ${at('goods')} SET body = REPEAT('ü☃𝄞', 20), blobbed = REPEAT(0xfffe, 40) WHERE id = 2`,
    )
    const p = await h.engine.data.browse(s, {
      container: goods,
      filter: null,
      sort: [{ field: ['id'], dir: 'asc' }],
      page,
      truncate: 10,
    })
    const [pen, ink, desk] = p.records
    expect(pen?.truncated).toBeUndefined()
    expect(cells(pen)[3]).toBe('ink')
    expect(ink?.truncated).toEqual([['body'], ['blobbed']])
    expect(cells(ink)[3]).toBe('ü☃𝄞ü☃𝄞ü☃𝄞ü')
    expect(cells(ink)[4]).toEqual({ b64: Buffer.from('fffe'.repeat(5), 'hex').toString('base64'), bytes: 10 })
    expect(desk?.truncated).toEqual([['body']])
    // short columns are never cut, whatever the limit
    expect(cells(desk)[1]).toBe('desk')
    const whole = cells(await h.engine.data.get(s, goods, ink?.id as RecordId))
    expect(whole[3]).toBe('ü☃𝄞'.repeat(20))
    expect((whole[4] as { bytes: number }).bytes).toBe(80)
  })

  it('counts exactly on request, and by the statistics when a table is too large to count by default', async () => {
    const exact = await h.engine.data.count(s, { container: goods, filter: null, mode: 'exact' })
    expect(exact).toEqual({ value: 3, quality: 'exact' })
    const auto = await h.engine.data.count(s, { container: goods, filter: null })
    expect(auto).toEqual({ value: 3, quality: 'exact' })
    const estimate = await h.engine.data.count(s, { container: goods, filter: null, mode: 'estimate' })
    expect(estimate.quality).toBe('estimated')
    const filtered = await h.engine.data.count(s, {
      container: goods,
      filter: { field: ['price'], op: 'gt', value: '10' },
      mode: 'estimate',
    })
    expect(filtered.quality).toBe('estimated')
    expect(filtered.value).toBeGreaterThanOrEqual(0)
    expect(MYSQL_EXACT_COUNT_LIMIT).toBeGreaterThan(1000)
    const view = await h.engine.data.count(s, { container: tableRef(DB, 'cheap', 'view'), filter: null })
    expect(view).toEqual({ value: 2, quality: 'exact' })
  })

  it('offers the insert form the defaults, the numbering and the generated columns of the table', async () => {
    const form = await h.engine.data.insertForm(s, goods)
    const by = Object.fromEntries(form.fields.map((f) => [f.path[0], f]))
    expect(by.id).toMatchObject({ identity: 'by-default', initial: 'default', editable: true })
    expect(by.name).toMatchObject({ initial: 'default', nullable: false })
    expect(by.name?.default).toMatch(/unnamed/)
    expect(by.price).toMatchObject({ initial: 'null', nullable: true, default: null })
    expect(by.shout).toMatchObject({ generated: true, editable: false })
  })
})

describe('any text value', () => {
  it('is written, found by equality and by containment, and read back unchanged', async () => {
    await h.run(
      `DROP TABLE IF EXISTS ${at('notes')}`,
      `CREATE TABLE ${at('notes')} (id INT NOT NULL PRIMARY KEY, t VARCHAR(64) NOT NULL) ENGINE=InnoDB COLLATE=utf8mb4_bin`,
    )
    const notes = tableRef(DB, 'notes')
    const alphabet = [
      "'",
      '"',
      '\\',
      '`',
      '%',
      '_',
      '|',
      '\n',
      '\r',
      '\0',
      '\u001a',
      ';',
      '-',
      '/',
      '*',
      '#',
      ' ',
      'a',
      'Z',
      'ü',
      '☃',
      '𝄞',
    ]
    let seed = 0x1f123bb5
    const next = () => {
      seed ^= seed << 13
      seed ^= seed >>> 17
      seed ^= seed << 5
      return (seed >>> 0) / 0x100000000
    }
    const texts = new Set<string>()
    while (texts.size < 60) {
      let out = ''
      const length = 1 + Math.floor(next() * 10)
      for (let j = 0; j < length; j++) out += alphabet[Math.floor(next() * alphabet.length)]
      // the server compares CHAR and VARCHAR without their trailing spaces
      texts.add(`${out}.`)
    }
    const values = [...texts]
    const res = await apply(
      notes,
      ...values.map(
        (t, i): Change => ({
          op: 'insert',
          values: [
            { field: ['id'], value: String(i) },
            { field: ['t'], value: t },
          ],
        }),
      ),
    )
    expect(res.results.filter((r) => r.error !== undefined)).toEqual([])
    expect((await rows(notes, ['id'])).map((r) => cells(r)[1])).toEqual(values)
    for (const [i, t] of values.entries()) {
      const eq = await h.engine.data.browse(s, {
        container: notes,
        filter: { field: ['t'], op: 'eq', value: t },
        sort: [],
        page,
      })
      expect(
        eq.records.map((r) => cells(r)[0]),
        JSON.stringify(t),
      ).toEqual([String(i)])
      const part = Array.from(t).slice(1, 4).join('')
      const found = await h.engine.data.browse(s, {
        container: notes,
        filter: { field: ['t'], op: 'contains', value: part },
        sort: [{ field: ['id'], dir: 'asc' }],
        page,
      })
      expect(
        found.records.map((r) => cells(r)[1]),
        JSON.stringify(part),
      ).toEqual(values.filter((v) => v.includes(part)))
    }
    expect(await scalar(`SELECT COUNT(*) FROM ${at('notes')} WHERE t = ${lit(values[0] as string)}`)).toBe(
      '1',
    )
  })
})
