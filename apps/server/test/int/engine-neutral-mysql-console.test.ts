import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type Json,
  type NeutralApp,
  SQL,
  admin,
  createFixture,
  isMariaDb,
  neutralApp,
  unique,
  until,
} from './engine-neutral-mysql-support.ts'

/**
 * The query console of the engine-neutral API on a MySQL or MariaDB server: a script statement by
 * statement, delimiters, the place of an error, limits and order, editable results and cancel.
 * The counterpart of "the query console" in test/pg/neutral-api.pg.test.ts.
 */
let db: string
let user: string
let t: NeutralApp
let plain: NeutralApp
let base: string
let mariadb: boolean

const PASSWORD = 'Nz-pass-1!'
const errorOf = (r: { json: Json }) => r.json.error as Json
const run = async (app: NeutralApp, text: string, more: Json = {}, path = `${base}/execute`) =>
  app.post(path, { query: { language: SQL, text }, ...more })

beforeAll(async () => {
  mariadb = await isMariaDb()
  db = unique('con')
  user = unique('c')
  await createFixture(db)
  await admin(
    `CREATE USER '${user}'@'%' IDENTIFIED BY '${PASSWORD}'`,
    `GRANT SELECT ON \`${db}\`.* TO '${user}'@'%'`,
  )
  base = `/api/servers/1/databases/${db}`
  t = neutralApp()
  expect((await t.login()).status).toBe(200)
  plain = neutralApp()
  expect((await plain.login(user, PASSWORD)).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await plain?.close()
  await admin(`DROP DATABASE IF EXISTS \`${db}\``, `DROP USER IF EXISTS '${user}'@'%'`)
})

describe('the query console', () => {
  it('runs a script statement by statement and stops at the first error, with its place', async () => {
    const text = 'select id, first_name from customers order by id; select 1 +; select 3'
    const r = await run(t, text)
    expect(r.status).toBe(200)
    const st = r.json.statements as Json[]
    expect(st).toHaveLength(2)
    expect(st[0]).toMatchObject({ index: 0, start: 0, end: 48, type: 'SELECT', effect: 'read', error: null })
    expect(st[0]?.rows.map((row: string[]) => row[0])).toEqual(['10', '11', '12', '13'])
    expect(st[1]?.error).toMatchObject({
      engine: 'mysql',
      kind: 'syntax',
      code: '1064',
      sqlState: '42000',
      statement: 'select 1 +',
      // the statement ended where more was expected
      position: 10,
      scriptPosition: 60,
    })
    expect(text.slice(st[1]?.start, st[1]?.end)).toBe('select 1 +')
    expect(r.json).toMatchObject({ skipped: 1, tab: null })

    // with onError 'continue' the rest runs, and the place is the one of the word the server names
    const script = 'select 1;\nselect *\nfrom customers wher id = 1;\nselect 3'
    const all = await run(t, script, { onError: 'continue' })
    const three = all.json.statements as Json[]
    expect(three.map((s) => s.error?.kind ?? null)).toEqual([null, 'syntax', null])
    expect(three[1]?.error.position).toBe('select *\nfrom customers wher '.length)
    expect(script.slice(three[1]?.error.scriptPosition).startsWith('id = 1')).toBe(true)
    expect(three[2]?.rows).toEqual([['3']])
    expect(all.json.skipped).toBe(0)
  })

  it('an error that is not one of syntax has no place; quoted semicolons do not split', async () => {
    const r = await run(
      t,
      "select 'a;b' as s, `first_name` from customers where notes = 'semi;colon'; select * from nope",
    )
    const st = r.json.statements as Json[]
    expect(st).toHaveLength(2)
    expect(st[0]?.rows).toEqual([['a;b', 'Tim']])
    expect(st[1]?.error).toMatchObject({
      engine: 'mysql',
      kind: 'not-found',
      code: '1146',
      sqlState: '42S02',
      position: null,
      scriptPosition: null,
    })
    // comments are no statements
    const comments = await run(t, '-- nothing\n/* at all */\n# here\n')
    expect(comments.json.statements).toEqual([])
  })

  it('DELIMITER lets a body hold semicolons, and is no statement itself', async () => {
    const proc = unique('proc')
    const text = [
      'DELIMITER $$',
      `create procedure ${proc}() begin select 1 as one; select 2 as two; end$$`,
      `create function ${proc}_f(n int) returns int deterministic begin declare r int; set r = n + 1; return r; end$$`,
      'DELIMITER ;',
      `call ${proc}(); select ${proc}_f(41) as v;`,
      'DELIMITER //',
      `drop procedure ${proc}// drop function ${proc}_f//`,
    ].join('\n')
    const r = await run(t, text)
    expect(r.status).toBe(200)
    const st = r.json.statements as Json[]
    expect(st.map((s) => [s.type, s.error?.message ?? null])).toEqual([
      ['CREATE', null],
      ['CREATE', null],
      ['CALL', null],
      ['SELECT', null],
      ['DROP', null],
      ['DROP', null],
    ])
    expect(st[0]).toMatchObject({ effect: 'structure', reloads: true, columns: null })
    expect(text.slice(st[0]?.start, st[0]?.end)).toBe(
      `create procedure ${proc}() begin select 1 as one; select 2 as two; end`,
    )
    // a call that answers several results shows the last one
    expect(st[2]?.columns.map((c: Json) => c.name)).toEqual(['two'])
    expect(st[2]?.rows).toEqual([['2']])
    expect(st[3]?.rows).toEqual([['42']])
    // an error after a delimiter change is placed in the script as it was written
    const bad = await run(t, 'DELIMITER $$\nselect 1$$\nselect 2 frm customers$$')
    const two = bad.json.statements as Json[]
    expect(two[1]?.error).toMatchObject({ kind: 'syntax' })
    expect('DELIMITER $$\nselect 1$$\nselect 2 frm customers$$'.slice(two[1]?.error.scriptPosition)).toMatch(
      /^customers/,
    )
  })

  it('limits a result that can be limited, pages it and reorders it', async () => {
    const text = 'select id, -id as m from customers'
    const r = await run(t, text, { limit: 2 })
    const s = r.json.statements[0] as Json
    expect(s.rows).toHaveLength(2)
    expect(s).toMatchObject({ hasMore: true, paged: true })
    const next = await run(t, text, { limit: 2, offset: 3 })
    expect(next.json.statements[0].rows).toHaveLength(1)
    expect(next.json.statements[0].hasMore).toBe(false)
    const ordered = await run(t, text, { limit: 3, orderBy: [{ column: 'm', dir: 'asc' }] })
    expect((ordered.json.statements[0].rows as string[][]).map((row) => row[0])).toEqual(['13', '12', '11'])
    // a statement with its own limit keeps it; what cannot be limited is shown up to the limit
    const own = await run(t, 'select id from customers order by id limit 1', { limit: 3 })
    expect(own.json.statements[0].rows).toEqual([['10']])
    const show = await run(t, 'show columns from customers', { limit: 3 })
    expect(show.json.statements[0]).toMatchObject({ paged: false, hasMore: true })
    expect(show.json.statements[0].rows).toHaveLength(3)
    // an order is for one statement that has rows to order
    const many = await run(t, 'select 1; select 2', { orderBy: [{ column: '1', dir: 'asc' }] })
    expect([many.status, errorOf(many).code]).toEqual([400, 'VALIDATION'])
    const none = await run(t, 'show tables', { orderBy: [{ column: 'x', dir: 'asc' }] })
    expect([none.status, errorOf(none).code]).toEqual([400, 'VALIDATION'])
  })

  it('reports rows affected and statements that change the tree', async () => {
    const name = unique('t')
    const r = await run(
      t,
      `create table ${name} (id int primary key, v varchar(10));
       insert into ${name} values (1, 'a'), (2, 'b');
       update ${name} set v = 'c' where id > 5;
       update ${name} set v = 'c' where id = 1;
       analyze table ${name};
       drop table ${name}`,
    )
    expect(r.status).toBe(200)
    const st = r.json.statements as Json[]
    expect(st.map((s) => [s.type, s.error?.message ?? null])).toEqual([
      ['CREATE', null],
      ['INSERT', null],
      ['UPDATE', null],
      ['UPDATE', null],
      ['ANALYZE', null],
      ['DROP', null],
    ])
    expect(st[0]).toMatchObject({ effect: 'structure', reloads: true, columns: null })
    expect(st[1]).toMatchObject({ effect: 'data', affected: 2, reloads: false })
    expect(st[2]?.affected).toBe(0)
    expect(st[3]?.affected).toBe(1)
    expect(st[4]?.columns).not.toBeNull()
    expect(st[5]?.reloads).toBe(true)
    // the engine does not report the state of a transaction
    expect(r.json.transaction).toBeNull()
  })

  it('rows of one table with its key are editable through the change API', async () => {
    const r = await run(t, 'select code, label from unique_only order by code')
    const s = r.json.statements[0] as Json
    expect(s.editable).not.toBeNull()
    expect(s.editable.container.path).toEqual([
      { kind: 'database', name: db },
      { kind: 'table', name: 'unique_only' },
    ])
    expect(s.editable.ids).toHaveLength((s.rows as unknown[]).length)
    const i = (s.rows as string[][]).findIndex((row) => row[0] === 'b')
    const upd = await t.post(`${base}/tables/unique_only/changes`, {
      changes: [{ op: 'update', id: s.editable.ids[i], set: [{ field: ['label'], value: 'from console' }] }],
    })
    expect(upd.json.ok).toBe(true)
    expect(await admin(`SELECT label FROM \`${db}\`.unique_only WHERE code = 'b'`)).toEqual([
      ['from console'],
    ])
    // the identity is the one the record page gives the same row
    const page = await t.post(`${base}/tables/unique_only/browse`, {
      filter: { field: ['code'], op: 'eq', value: 'b' },
    })
    expect(page.json.records[0].id).toBe(s.editable.ids[i])
    // a result without the key, a join, an expression, or a table that has no key is not
    for (const text of [
      'select label from unique_only',
      'select o.id, c.id from orders o join customers c on c.id = o.customer_id',
      'select 1',
      'select a, b, c from keyless',
      'select region, n from v_totals',
    ]) {
      expect([(await run(t, text)).json.statements[0].editable, text]).toEqual([null, text])
    }
    // an aliased column is still the key's
    const aliased = await run(t, 'select id as n, status from orders where id = 1000')
    expect(aliased.json.statements[0].editable?.ids).toHaveLength(1)
  })

  it('each run is its own session: what a script leaves open does not stay', async () => {
    const name = unique('tx')
    await admin(`CREATE TABLE \`${db}\`.\`${name}\` (id INT PRIMARY KEY) ENGINE=InnoDB`)
    // inside one script a transaction, a variable and a temporary table are there
    const one = await run(
      t,
      `set @v = 7; start transaction; insert into ${name} values (1); select count(*) from ${name}; select @v;
       create temporary table tmp_x (a int); insert into tmp_x values (1); select count(*) from tmp_x`,
      { tab: 'tab-a' },
    )
    const st = one.json.statements as Json[]
    expect(st.map((s) => s.error)).toEqual(st.map(() => null))
    expect(st[3]?.rows).toEqual([['1']])
    expect(st[4]?.rows).toEqual([['7']])
    expect(st[7]?.rows).toEqual([['1']])
    // the engine keeps no session for a tab
    expect(one.json.tab).toBeNull()
    // the transaction that was left open is undone, and nothing of the session is found again
    const two = await run(t, `select count(*) from ${name}; select @v; select count(*) from tmp_x`, {
      tab: 'tab-a',
      onError: 'continue',
    })
    const after = two.json.statements as Json[]
    expect(after[0]?.rows).toEqual([['0']])
    expect(after[1]?.rows).toEqual([[null]])
    expect(after[2]?.error).toMatchObject({ kind: 'not-found' })
    expect(await admin(`SELECT COUNT(*) FROM \`${db}\`.\`${name}\``)).toEqual([['0']])
    // a committed one stays; a USE does not reach the next run or the pages of the login
    const kept = await run(t, `begin; insert into ${name} values (2); commit; use mysql; select database()`)
    expect((kept.json.statements as Json[]).at(-1)?.rows).toEqual([['mysql']])
    expect(await admin(`SELECT COUNT(*) FROM \`${db}\`.\`${name}\``)).toEqual([['1']])
    expect((await run(t, 'select database()')).json.statements[0].rows).toEqual([[db]])
    const page = await t.post(`${base}/tables/${name}/browse`, {})
    expect(page.status).toBe(200)
    expect((await t.post('/api/servers/1/execute/close', { tab: 'tab-a' })).json).toEqual({ ok: true })
    await admin(`DROP TABLE \`${db}\`.\`${name}\``)
  })

  it('the database of the path is the current one; without one there is none', async () => {
    expect((await run(t, 'select database()')).json.statements[0].rows).toEqual([[db]])
    const top = await run(t, 'select database()', {}, '/api/servers/1/execute')
    expect(top.json.statements[0].rows).toEqual([[null]])
    // nor for the MySQL pages of the login: the selection of a run stays on no pooled connection
    for (let i = 0; i < 3; i++) {
      const classic = await t.post('/api/servers/1/query', { db: '', sql: 'select database()' })
      expect(classic.status).toBe(200)
      expect(classic.json.statements[0].result.rows).toEqual([[null]])
      expect((await run(t, 'select 1')).status).toBe(200)
    }
    const qualified = await run(t, `select count(*) from \`${db}\`.orders`, {}, '/api/servers/1/execute')
    expect(qualified.json.statements[0].rows).toEqual([['3']])
  })

  it('cancels a running statement, by run and by tab', async () => {
    for (const how of ['runId', 'tab'] as const) {
      const name = `${how}-${unique('k')}`.replace(/[^A-Za-z0-9_-]/g, '')
      const started = Date.now()
      // a sleep that is part of a query fails when it is interrupted
      const running = run(t, 'select id from customers where sleep(30) = 0; select 1', { [how]: name })
      let cancelled = false
      expect(
        await until(async () => {
          const c = await t.post('/api/servers/1/execute/cancel', { [how]: name })
          cancelled = c.json.cancelled === true
          return cancelled
        }, 10_000),
      ).toBe(true)
      const r = await running
      expect(Date.now() - started).toBeLessThan(20_000)
      expect(r.status).toBe(200)
      expect(r.json.statements[0].error).toMatchObject({
        engine: 'mysql',
        kind: 'cancelled',
        sqlState: '70100',
      })
      expect(r.json.skipped).toBe(1)
      // the login's connections are usable afterwards
      expect((await run(t, 'select 2', { [how]: name })).json.statements[0].rows).toEqual([['2']])
    }
    const nothing = await t.post('/api/servers/1/execute/cancel', { runId: 'nothing-runs' })
    expect(nothing.json).toEqual({ cancelled: false })
    expect((await t.post('/api/servers/1/execute/cancel', {})).status).toBe(400)
  })

  it('a database that does not exist is an error of the engine, not of the application', async () => {
    const r = await run(t, 'select 1', {}, '/api/servers/1/databases/bma_nz_no_such_db/execute')
    expect(r.status).toBe(404)
    expect(errorOf(r)).toMatchObject({
      code: 'ENGINE_ERROR',
      engine: 'mysql',
      kind: 'not-found',
      sqlstate: '42000',
    })
  })

  it('what the account may not do is the statement failing, with the server saying why', async () => {
    const r = await run(plain, 'select count(*) from orders; delete from orders; drop table orders')
    expect(r.status).toBe(200)
    const st = r.json.statements as Json[]
    expect(st[0]?.rows).toEqual([['3']])
    expect(st[1]?.error).toMatchObject({ engine: 'mysql', kind: 'permission', code: '1142' })
    expect(r.json.skipped).toBe(1)
    expect(await admin(`SELECT COUNT(*) FROM \`${db}\`.orders`)).toEqual([['3']])
  })

  it('a result of rows has no documents, and bytes travel as base64', async () => {
    const r = await run(t, 'select 1 as n, bin, bits, attrs from customers where id = 10')
    const s = r.json.statements[0] as Json
    expect(s).toMatchObject({ documents: null })
    expect(s.rows[0].slice(0, 3)).toEqual(['1', { b64: 'AP8Q', bytes: 3 }, { b64: 'BQ==', bytes: 1 }])
    expect(JSON.parse(s.rows[0][3])).toEqual({ vip: true, emoji: 'x' })
    expect(s.columns.map((c: Json) => c.rep)).toEqual([
      'integer',
      'bytes',
      'bytes',
      mariadb ? 'text' : 'json',
    ])
  })

  it(`reports the server it runs on (${process.env.BMA_TEST_PORT === '3307' ? 'MariaDB' : 'MySQL'})`, async () => {
    const r = await run(t, 'select version()')
    expect(/mariadb/i.test(r.json.statements[0].rows[0][0])).toBe(mariadb)
    expect((await t.get('/api/servers/1')).json.flavor).toBe(mariadb ? 'mariadb' : 'mysql')
  })
})
