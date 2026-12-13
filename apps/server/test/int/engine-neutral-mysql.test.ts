import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { isRowFormat } from '../../src/engines/row-formats.ts'
import {
  type Json,
  type NeutralApp,
  SQL,
  admin,
  connectionsOf,
  createFixture,
  isMariaDb,
  neutralApp,
  q,
  unique,
} from './engine-neutral-mysql-support.ts'

/**
 * The engine-neutral API on a MySQL or MariaDB server that asks for it (`Servers[i].neutral_api`),
 * over HTTP: the tree, descriptions, the record pages with their filters and identities, change
 * sets and definitions. The counterpart of test/pg/neutral-api.pg.test.ts.
 */
let db: string
let user: string
let t: NeutralApp
let plain: NeutralApp
let base: string
let mariadb: boolean

const PASSWORD = 'Nz-pass-1!'
const dbRef = () => [{ kind: 'database', name: db }]
const errorOf = (r: { json: Json }) => r.json.error as Json
/** The values of one column of a browse page. */
const column = (page: Json, name: string): unknown[] => {
  const i = (page.columns as Json[]).findIndex((c) => c.name === name)
  return (page.records as Json[]).map((r) => r.values[i])
}

beforeAll(async () => {
  mariadb = await isMariaDb()
  db = unique('db')
  user = unique('u')
  await createFixture(db)
  await admin(
    `CREATE USER '${user}'@'%' IDENTIFIED BY '${PASSWORD}'`,
    `GRANT SELECT ON \`${db}\`.* TO '${user}'@'%'`,
    `GRANT UPDATE ON \`${db}\`.\`unique_only\` TO '${user}'@'%'`,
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

describe('the server scope', () => {
  it('names the engine, its capabilities and the ports it has', async () => {
    const r = await t.get('/api/servers/1')
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({
      index: 1,
      engine: 'mysql',
      flavor: mariadb ? 'mariadb' : 'mysql',
      namespaceLevels: ['database'],
      tabs: [{ key: 'databases' }, { key: 'sql' }],
      neutral: {
        label: 'MySQL',
        containers: ['table', 'view'],
        languages: [{ id: SQL, label: 'SQL', editor: 'sql-mysql' }],
        definitions: true,
        user: 'root',
      },
    })
    expect(r.json.capabilities.isSuperUser).toBe(true)
    expect(r.json.neutral.ports).toEqual(
      expect.arrayContaining(['queryLanguage', 'sqlLanguage', 'definitions']),
    )
    // a capability is on only when the engine has the port that serves it
    for (const port of ['ddl', 'accounts', 'activity', 'settings', 'status', 'explain', 'nativeDump'])
      expect(r.json.neutral.ports).not.toContain(port)
    const caps = r.json.caps as string[]
    expect(caps).toEqual(
      expect.arrayContaining([
        'structure.definitions',
        'query.native',
        'query.sql',
        'query.multi',
        'query.cancel',
        'edit.rows',
        'edit.keyless',
        'filter.raw',
        'count.exact',
        'count.estimate',
        'paging.offset',
        'transactions',
      ]),
    )
    for (const key of [
      'accounts',
      'status',
      'settings',
      'structure.create',
      'query.explain',
      'paging.cursor',
    ])
      expect(caps).not.toContain(key)
  })

  it('an account that is not an administrator is told so', async () => {
    const r = await plain.get('/api/servers/1')
    expect(r.status).toBe(200)
    expect(r.json.capabilities).toMatchObject({ isSuperUser: false })
    expect(r.json.capabilities.currentUser[0]).toBe(user)
    expect(r.json.neutral.user).toBe(user)
  })
})

describe('tree, search, completion, types', () => {
  it('walks server → database → tables and views → columns, paged and filtered', async () => {
    const top = await t.get(`/api/servers/1/tree?search=${db}`)
    expect(top.status).toBe(200)
    expect((top.json.nodes as Json[]).map((n) => [n.kind, n.label])).toEqual([['database', db]])
    const inside = await t.get(`/api/servers/1/tree${q({ parent: dbRef() })}`)
    const kinds = (inside.json.nodes as Json[]).map((n) => `${n.kind}:${n.label}`)
    expect(kinds).toEqual(
      expect.arrayContaining([
        'table:customers',
        'table:keyless',
        'table:orders',
        'table:unique_only',
        'view:v_customers',
        'view:v_totals',
        'procedure:p_two',
        'function:f_twice',
      ]),
    )
    const tables = await t.get(`/api/servers/1/tree${q({ parent: dbRef(), kinds: 'table', limit: 2 })}`)
    expect((tables.json.nodes as Json[]).map((n) => n.label)).toEqual(['customers', 'keyless'])
    expect(tables.json.nodes[0].page).toEqual({ pos: 0, total: 4 })
    const next = await t.get(`/api/servers/1/tree${q({ parent: dbRef(), kinds: 'table', limit: 2, pos: 2 })}`)
    expect((next.json.nodes as Json[]).map((n) => n.label)).toEqual(['orders', 'unique_only'])
    const found = await t.get(`/api/servers/1/tree${q({ parent: dbRef(), search: 'uniq' })}`)
    expect((found.json.nodes as Json[]).map((n) => n.label)).toEqual(['unique_only'])
    const columns = await t.get(
      `/api/servers/1/tree${q({ parent: [...dbRef(), { kind: 'table', name: 'orders' }], kinds: 'column' })}`,
    )
    expect((columns.json.nodes as Json[]).map((n) => n.label)).toEqual([
      'id',
      'customer_id',
      'amount',
      'region',
      'status',
      'external_ref',
      'placed_at',
    ])
    const below = await t.get(
      `/api/servers/1/tree${q({ parent: [...dbRef(), { kind: 'table', name: 'orders' }] })}`,
    )
    expect((below.json.nodes as Json[]).map((n) => `${n.kind}:${n.label}`)).toEqual(
      expect.arrayContaining(['index:PRIMARY', 'index:customer', 'trigger:orders_bi']),
    )
  })

  it('a malformed or unknown parent is refused cleanly', async () => {
    const schema = await t.get(
      `/api/servers/1/tree${q({ parent: [...dbRef(), { kind: 'schema', name: 'public' }] })}`,
    )
    expect([schema.status, errorOf(schema).code]).toEqual([400, 'VALIDATION'])
    const bad = await t.get('/api/servers/1/tree?parent=%7Bnot-json')
    expect(bad.status).toBe(400)
    const missing = await t.get(
      `/api/servers/1/tree${q({ parent: [{ kind: 'database', name: 'bma_nz_no_such_db' }] })}`,
    )
    expect(missing.status).toBeGreaterThanOrEqual(400)
    expect(missing.status).toBeLessThan(500)
    expect(errorOf(missing)).toMatchObject({ code: 'ENGINE_ERROR', engine: 'mysql' })
  })

  it('search finds names below a scope', async () => {
    const r = await t.get(`/api/servers/1/search${q({ scope: dbRef(), text: 'cust' })}`)
    expect(r.status).toBe(200)
    expect((r.json.nodes as Json[]).map((n) => `${n.kind}:${n.label}`)).toEqual(
      expect.arrayContaining(['table:customers', 'view:v_customers', 'column:customer_id']),
    )
    const tables = await t.get(`/api/servers/1/search${q({ scope: dbRef(), text: 'cust', kinds: 'table' })}`)
    expect((tables.json.nodes as Json[]).map((n) => n.label)).toEqual(['customers'])
    const server = await t.get(`/api/servers/1/search${q({ scope: [], text: db })}`)
    expect((server.json.nodes as Json[]).map((n) => `${n.kind}:${n.label}`)).toEqual([`database:${db}`])
  })

  it('completion names the containers and their fields', async () => {
    const r = await t.get(`${base}/completion`)
    expect(r.status).toBe(200)
    const orders = (r.json.containers as Json[]).find((c) => c.ref.path[1].name === 'orders')
    expect(orders).toMatchObject({ kind: 'table' })
    expect(orders?.fields).toContain('placed_at')
    expect((r.json.containers as Json[]).some((c) => c.kind === 'view')).toBe(true)
  })

  it('the type catalogue and one type', async () => {
    const list = await t.get(`${base}/types`)
    expect(list.status).toBe(200)
    expect(JSON.stringify(list.json.groups)).toContain('varchar')
    const one = await t.get(`${base}/types/describe${q({ type: 'decimal(10,2)' })}`)
    expect(one.json).toMatchObject({ nativeType: 'decimal(10,2)', rep: 'decimal', editor: 'number' })
    expect((one.json.operators as Json[]).map((o) => o.op)).toEqual(expect.arrayContaining(['eq', 'between']))
    // an unknown type is opaque, never an error
    const odd = await t.get(`${base}/types/describe${q({ type: 'no_such_type' })}`)
    expect(odd.status).toBe(200)
    expect(odd.json.rep).toBe('opaque')
    expect((await t.get(`${base}/types/describe`)).status).toBe(400)
  })
})

describe('describe', () => {
  it('a table: fields, keys, relations, features', async () => {
    const r = await t.get(`${base}/tables/orders`)
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ kind: 'table', ref: { server: 1 } })
    const int = mariadb ? 'int(11)' : 'int'
    expect((r.json.fields as Json[]).map((f) => [f.path[0], f.nativeType, f.nullable])).toEqual([
      // the type as the server prints it: MariaDB keeps the display width
      ['id', int, false],
      ['customer_id', int, false],
      ['amount', 'decimal(10,2)', false],
      ['region', 'varchar(8)', false],
      ['status', 'varchar(12)', false],
      ['external_ref', 'varchar(20)', true],
      ['placed_at', 'datetime', false],
    ])
    expect(r.json.keys).toEqual([expect.objectContaining({ primary: true, fields: [['id']] })])
    expect(JSON.stringify(r.json.relations)).toContain('customers')
    const customers = await t.get(`${base}/tables/customers`)
    expect(customers.json.comment).toBe('people')
    const full = (customers.json.fields as Json[]).find((f) => f.path[0] === 'full_name')
    expect(full?.generated).toBe(true)
  })

  it('a view answers as a view; what does not exist is the engine saying so', async () => {
    const view = await t.get(`${base}/views/v_customers`)
    expect(view.status).toBe(200)
    expect(view.json.kind).toBe('view')
    const missing = await t.get(`${base}/tables/no_such_table`)
    expect(missing.status).toBe(404)
    expect(errorOf(missing)).toMatchObject({ code: 'ENGINE_ERROR', engine: 'mysql', kind: 'not-found' })
  })

  it('resolves a container by its name alone, whatever its kind', async () => {
    const table = await t.get(`${base}/containers/orders`)
    expect(table.json).toEqual({
      ref: { server: 1, path: [...dbRef(), { kind: 'table', name: 'orders' }] },
      kind: 'table',
    })
    const view = await t.get(`${base}/containers/v_totals`)
    expect(view.json.kind).toBe('view')
    for (const name of ['no_such_thing', 'p_two', 'ORDERS']) {
      const r = await t.get(`${base}/containers/${name}`)
      expect([name, r.status, errorOf(r)?.code]).toEqual([name, 404, 'NOT_FOUND'])
    }
  })
})

describe('browse', () => {
  it('pages, sorts, projects and counts', async () => {
    const all = await t.post(`${base}/tables/customers/browse`, {
      sort: [{ field: ['id'], dir: 'desc' }],
      projection: [['id'], ['first_name']],
    })
    expect(all.status).toBe(200)
    expect((all.json.columns as Json[]).map((c) => c.name)).toEqual(['id', 'first_name'])
    expect(column(all.json, 'id')).toEqual(['13', '12', '11', '10'])
    expect(all.json.count).toEqual({ value: 4, quality: 'exact' })
    const second = await t.post(`${base}/tables/customers/browse`, {
      sort: [{ field: ['id'], dir: 'asc' }],
      page: { offset: 1, limit: 1 },
      count: 'none',
    })
    expect(column(second.json, 'id')).toEqual(['11'])
    expect(second.json.count).toBeNull()
    const est = await t.post(`${base}/tables/customers/count`, { mode: 'estimate' })
    expect(est.json.quality).toBe('estimated')
    const exact = await t.post(`${base}/tables/customers/count`, {
      mode: 'exact',
      filter: { field: ['active'], op: 'eq', value: '1' },
    })
    expect(exact.json).toEqual({ value: 3, quality: 'exact' })
    // a view that groups has rows, and they have no address
    const totals = await t.post(`${base}/views/v_totals/browse`, {
      sort: [{ field: ['region'], dir: 'asc' }],
    })
    expect((totals.json.records as Json[]).map((r) => [r.id, r.values])).toEqual([
      [null, ['eu', '2']],
      [null, ['us', '1']],
    ])
  })

  it('filters on every type group with the operators its type declares', async () => {
    const eu = { field: ['region'], op: 'eq', value: 'eu' }
    const cases: Array<[string, string, Json, number]> = [
      ['text eq', 'orders', eu, 2],
      ['text in', 'orders', { field: ['region'], op: 'in', values: ['eu', 'us'] }, 3],
      ['text like', 'customers', { field: ['first_name'], op: 'like', value: 'A%' }, 1],
      ['text contains', 'customers', { field: ['last_name'], op: 'contains', value: 'ller' }, 1],
      ['text startsWith', 'customers', { field: ['last_name'], op: 'startsWith', value: 'Hop' }, 1],
      ['text endsWith', 'customers', { field: ['last_name'], op: 'endsWith', value: "O'Neil" }, 1],
      ['text regex', 'customers', { field: ['first_name'], op: 'regex', value: '^(Ada|Zo)' }, 2],
      ['long text contains', 'customers', { field: ['notes'], op: 'contains', value: 'ünï' }, 1],
      ['null', 'orders', { field: ['external_ref'], op: 'isNull' }, 1],
      ['not null', 'orders', { field: ['external_ref'], op: 'isNotNull' }, 2],
      ['decimal gt', 'orders', { field: ['amount'], op: 'gt', value: '9.99' }, 2],
      ['decimal between', 'orders', { field: ['amount'], op: 'between', values: ['0.01', '10'] }, 2],
      ['integer ne', 'orders', { field: ['customer_id'], op: 'ne', value: '10' }, 1],
      ['integer notIn', 'orders', { field: ['id'], op: 'notIn', values: ['1000', '1001'] }, 1],
      ['float le', 'customers', { field: ['score'], op: 'le', value: '3' }, 2],
      ['boolean (tinyint)', 'customers', { field: ['active'], op: 'eq', value: '0' }, 1],
      ['date lt', 'customers', { field: ['born'], op: 'lt', value: '1900-01-01' }, 1],
      ['datetime ge', 'customers', { field: ['seen'], op: 'ge', value: '2025-03-01 00:00:00' }, 2],
      ['time lt', 'customers', { field: ['at'], op: 'lt', value: '09:00:00' }, 1],
      ['year eq', 'customers', { field: ['yr'], op: 'eq', value: '2025' }, 1],
      ['enum eq', 'customers', { field: ['mood'], op: 'eq', value: 'happy' }, 1],
      ['enum in', 'customers', { field: ['mood'], op: 'in', values: ['ok', 'sad'] }, 3],
      ['set member', 'customers', { field: ['tags'], op: 'hasMember', value: 'code' }, 2],
      ['bytes not null', 'customers', { field: ['bin'], op: 'isNotNull' }, 3],
      ['bit null', 'customers', { field: ['bits'], op: 'isNull' }, 1],
      ['and / not', 'orders', { and: [eu, { not: { field: ['status'], op: 'eq', value: 'void' } }] }, 1],
      [
        'or',
        'orders',
        {
          or: [
            { field: ['status'], op: 'eq', value: 'void' },
            { field: ['region'], op: 'eq', value: 'us' },
          ],
        },
        2,
      ],
    ]
    // MariaDB's JSON is LONGTEXT with a check: it has the operators of text
    if (!mariadb)
      cases.push([
        'json contains',
        'customers',
        { field: ['attrs'], op: 'jsonContains', value: '{"vip": true}' },
        1,
      ])
    const got: Array<[string, number | string]> = []
    for (const [label, table, filter] of cases) {
      const r = await t.post(`${base}/tables/${table}/browse`, { filter, count: 'exact' })
      got.push([label, r.status === 200 ? (r.json.records as Json[]).length : JSON.stringify(r.json)])
      if (r.status === 200) expect(r.json.count.value).toBe((r.json.records as Json[]).length)
    }
    expect(got).toEqual(cases.map(([label, , , n]) => [label, n]))
  })

  it('every operator a column type declares is accepted for that column', async () => {
    const described = (await t.get(`${base}/tables/customers`)).json
    const sample: Record<string, string> = {
      integer: '1',
      decimal: '1.5',
      float: '1.5',
      date: '2000-01-01',
      time: '10:00:00',
      timestamp: '2000-01-01 00:00:00',
      json: '{"vip": true}',
      bytes: '1',
    }
    const refused: string[] = []
    let asked = 0
    for (const field of described.fields as Json[]) {
      const type = (await t.get(`${base}/types/describe${q({ type: field.nativeType })}`)).json
      for (const o of type.operators as Json[]) {
        const value = sample[type.rep as string] ?? (o.op.toLowerCase().includes('regex') ? '^a' : 'a')
        const filter =
          o.operands === 0
            ? { field: field.path, op: o.op }
            : o.operands === 1
              ? { field: field.path, op: o.op, value }
              : { field: field.path, op: o.op, values: [value, value] }
        const r = await t.post(`${base}/tables/customers/browse`, { filter, count: 'none' })
        asked++
        if (r.status !== 200)
          refused.push(`${field.path[0]} (${field.nativeType}) ${o.op}: ${JSON.stringify(r.json)}`)
      }
    }
    expect(asked).toBeGreaterThan(80)
    expect(refused).toEqual([])
  })

  it('an operator the type does not declare, or an unknown field, is a clean refusal', async () => {
    const op = await t.post(`${base}/tables/orders/browse`, {
      filter: { field: ['amount'], op: '<', value: '1' },
    })
    expect(op.status).toBe(400)
    const undeclared = await t.post(`${base}/tables/orders/browse`, {
      filter: { field: ['amount'], op: 'hasMember', value: '1' },
    })
    expect(undeclared.status).toBe(400)
    expect(errorOf(undeclared)).toMatchObject({ code: 'ENGINE_ERROR', engine: 'mysql' })
    const field = await t.post(`${base}/tables/orders/browse`, { filter: { field: ['nope'], op: 'isNull' } })
    expect(field.status).toBe(400)
    expect(JSON.stringify(field.json)).toContain('nope')
  })

  it('a raw filter runs in the language of the engine', async () => {
    const r = await t.post(`${base}/tables/orders/browse`, {
      filter: { raw: { language: SQL, text: "amount > 5 AND `region` = 'eu'" } },
    })
    expect(r.status).toBe(200)
    expect((r.json.records as Json[]).length).toBe(2)
    for (const text of ['amount >', '1; DROP TABLE orders', '1) OR (1', "amount > '5"]) {
      const bad = await t.post(`${base}/tables/orders/browse`, { filter: { raw: { language: SQL, text } } })
      expect([text, bad.status, errorOf(bad)?.code]).toEqual([text, 400, 'ENGINE_ERROR'])
    }
    expect(await admin(`SELECT COUNT(*) FROM \`${db}\`.orders`)).toEqual([['3']])
  })

  it('truncated values are marked; the whole record comes from /record', async () => {
    const page = await t.post(`${base}/tables/customers/browse`, {
      sort: [{ field: ['id'], dir: 'asc' }],
      projection: [['id'], ['email'], ['notes'], ['bin']],
      truncate: 5,
    })
    const first = page.json.records[0] as Json
    // short types come whole; what is cut is the long ones
    expect(first.values.slice(0, 3)).toEqual(['10', 'ada@example.org', 'long '])
    expect(first.truncated).toEqual([['notes']])
    const whole = await t.post(`${base}/tables/customers/record`, { id: first.id })
    expect(whole.status).toBe(200)
    const rec = whole.json.record as Json
    const values = JSON.stringify(rec.values)
    expect(values).toContain('ada@example.org')
    expect(values).toContain('long text long text')
    // bytes travel as base64 with their length
    expect(values).toContain(JSON.stringify({ b64: 'AP8Q', bytes: 3 }))
    expect(rec.truncated).toBeUndefined()
    expect(rec.id).toBe(first.id)
  })
})

describe('record identities and change sets', () => {
  const browseAll = async (table: string, app = t) =>
    (await app.post(`${base}/tables/${table}/browse`, { count: 'none' })).json as Json

  it('edits a row by its primary key and answers it as stored', async () => {
    const before = await t.post(`${base}/tables/orders/browse`, {
      filter: { field: ['id'], op: 'eq', value: '1002' },
    })
    const id = before.json.records[0].id as string
    const changes = [
      {
        op: 'update',
        id,
        set: [
          { field: ['status'], value: "it's paid" },
          { field: ['amount'], value: '12.50' },
        ],
      },
    ]
    const preview = await t.post(`${base}/tables/orders/changes/preview`, { changes })
    expect(preview.status).toBe(200)
    expect(preview.json.statements).toHaveLength(1)
    expect(preview.json.statements[0].language).toBe(SQL)
    expect(preview.json.statements[0].text).toMatch(new RegExp(`^UPDATE \`${db}\`\\.\`orders\``))
    expect(preview.json.statements[0].text).toContain("'it\\'s paid'")
    // a preview changes nothing
    expect(await admin(`SELECT status FROM \`${db}\`.orders WHERE id = 1002`)).toEqual([['new']])

    const done = await t.post(`${base}/tables/orders/changes`, { changes, returning: true })
    expect(done.status).toBe(200)
    expect(done.json).toMatchObject({ ok: true, atomicity: 'all' })
    expect(done.json.results[0].affected).toBe(1)
    expect(done.json.executed.map((x: Json) => x.text).join('\n')).toMatch(/UPDATE/)
    expect(await admin(`SELECT status, amount FROM \`${db}\`.orders WHERE id = 1002`)).toEqual([
      ["it's paid", '12.50'],
    ])
    // the identity of a keyed row survives an edit that leaves its key alone
    expect(done.json.results[0].id).toBe(id)
    const again = await t.post(`${base}/tables/orders/record`, { id })
    expect(JSON.stringify(again.json.record.values)).toContain("it's paid")

    // what the server refuses comes back as its own error, and nothing is kept
    const refused = await t.post(`${base}/tables/orders/changes`, {
      changes: [{ op: 'update', id, set: [{ field: ['customer_id'], value: '999' }] }],
    })
    expect(refused.status).toBe(200)
    expect(refused.json.ok).toBe(false)
    expect(refused.json.results[0].error).toMatchObject({ engine: 'mysql', kind: 'constraint', code: '1452' })
    expect(await admin(`SELECT customer_id FROM \`${db}\`.orders WHERE id = 1002`)).toEqual([['11']])
  })

  it('a changed key gives the record a new identity', async () => {
    const page = await t.post(`${base}/tables/unique_only/browse`, {
      filter: { field: ['code'], op: 'eq', value: 'a' },
    })
    const id = page.json.records[0].id as string
    const moved = await t.post(`${base}/tables/unique_only/changes`, {
      changes: [{ op: 'update', id, set: [{ field: ['code'], value: 'a2' }] }],
    })
    expect(moved.json.ok).toBe(true)
    const now = moved.json.results[0].id as string
    expect(now).not.toBe(id)
    expect((await t.post(`${base}/tables/unique_only/record`, { id })).json).toEqual({ record: null })
    expect((await t.post(`${base}/tables/unique_only/record`, { id: now })).json.record.values).toEqual([
      'a2',
      'first',
    ])
  })

  it('inserts with defaults and deletes, in one transaction', async () => {
    const ins = await t.post(`${base}/tables/unique_only/changes`, {
      changes: [
        {
          op: 'insert',
          values: [
            { field: ['code'], value: 'n1' },
            { field: ['label'], value: 'one' },
          ],
        },
        {
          op: 'insert',
          values: [
            { field: ['code'], value: 'n2' },
            { field: ['label'], value: null, useDefault: true },
          ],
        },
      ],
    })
    expect(ins.status).toBe(200)
    expect(ins.json.ok).toBe(true)
    const ids = (ins.json.results as Json[]).map((r) => r.id)
    expect(ids.every((i) => typeof i === 'string')).toBe(true)
    expect(await admin(`SELECT label FROM \`${db}\`.unique_only WHERE code = 'n2'`)).toEqual([['none']])
    const del = await t.post(`${base}/tables/unique_only/changes`, {
      changes: [{ op: 'delete', id: ids[0] }],
    })
    expect(del.json).toMatchObject({ ok: true })
    expect(await admin(`SELECT code FROM \`${db}\`.unique_only WHERE code LIKE 'n%' ORDER BY 1`)).toEqual([
      ['n2'],
    ])

    // a failing change undoes the ones before it
    const failing = await t.post(`${base}/tables/unique_only/changes`, {
      changes: [
        { op: 'insert', values: [{ field: ['code'], value: 'n3' }] },
        { op: 'insert', values: [{ field: ['code'], value: 'n2' }] },
      ],
    })
    expect(failing.status).toBe(200)
    expect(failing.json.ok).toBe(false)
    const err = (failing.json.results as Json[]).find((r) => r.error)?.error as Json
    expect(err).toMatchObject({ engine: 'mysql', kind: 'constraint', code: '1062', sqlState: '23000' })
    expect(await admin(`SELECT COUNT(*) FROM \`${db}\`.unique_only WHERE code = 'n3'`)).toEqual([['0']])

    // an auto-increment key is known after the insert
    const order = await t.post(`${base}/tables/orders/changes`, {
      changes: [
        {
          op: 'insert',
          values: [
            { field: ['customer_id'], value: '12' },
            { field: ['amount'], value: '1.00' },
            { field: ['region'], value: 'eu' },
            { field: ['status'], value: '' },
            { field: ['placed_at'], value: '2025-06-01 00:00:00' },
          ],
        },
      ],
      returning: true,
    })
    expect(order.json.ok).toBe(true)
    const made = await t.post(`${base}/tables/orders/record`, { id: order.json.results[0].id })
    // the trigger of the table ran
    expect(JSON.stringify(made.json.record.values)).toContain('"new"')
    await t.post(`${base}/tables/orders/changes`, {
      changes: [{ op: 'delete', id: order.json.results[0].id }],
    })
    expect(await admin(`SELECT COUNT(*) FROM \`${db}\`.orders`)).toEqual([['3']])
  })

  it('addresses one of two identical keyless rows, and notices that it changed', async () => {
    const page = await browseAll('keyless')
    const dups = (page.records as Json[]).filter((r) => r.values[1] === 'dup')
    expect(dups).toHaveLength(2)
    const [one] = dups as [Json, Json]
    expect(typeof one.id).toBe('string')
    const upd = await t.post(`${base}/tables/keyless/changes`, {
      changes: [{ op: 'update', id: one.id, set: [{ field: ['c'], value: 'first' }] }],
    })
    expect(upd.json).toMatchObject({ ok: true })
    // of two rows that are equal in every column one is changed, not both
    expect(upd.json.results[0].affected).toBe(1)
    expect(await admin(`SELECT COUNT(*) FROM \`${db}\`.keyless WHERE c = 'first'`)).toEqual([['1']])
    // the row the server answers for the identity it has now
    const now = upd.json.results[0].id as string
    expect(now).not.toBe(one.id)
    expect((await t.post(`${base}/tables/keyless/record`, { id: now })).json.record.values).toEqual([
      '1',
      'dup',
      'first',
    ])
    // an identity read before a change names a row that is no longer what it was
    const solo = (page.records as Json[]).find((r) => r.values[1] === 'solo') as Json
    await admin(`UPDATE \`${db}\`.keyless SET c = 'moved' WHERE b = 'solo'`)
    const stale = await t.post(`${base}/tables/keyless/changes`, {
      changes: [{ op: 'update', id: solo.id, set: [{ field: ['c'], value: 'again' }] }],
    })
    expect(stale.status).toBe(200)
    expect(stale.json.ok).toBe(false)
    expect(stale.json.results[0].error).toMatchObject({ engine: 'mysql', kind: 'conflict' })
    expect(await admin(`SELECT COUNT(*) FROM \`${db}\`.keyless WHERE c = 'again'`)).toEqual([['0']])
    expect((await t.post(`${base}/tables/keyless/record`, { id: solo.id })).json).toEqual({ record: null })
    // the other duplicate is still addressable, and deleting it leaves the changed one
    const rest = await browseAll('keyless')
    const other = (rest.records as Json[]).find((r) => r.values[1] === 'dup' && r.values[2] === null) as Json
    const del = await t.post(`${base}/tables/keyless/changes`, { changes: [{ op: 'delete', id: other.id }] })
    expect(del.json.ok).toBe(true)
    expect(await admin(`SELECT COUNT(*) FROM \`${db}\`.keyless WHERE b = 'dup'`)).toEqual([['1']])
  })

  it('refuses an identity that was altered, or issued for another container or login', async () => {
    const orders = await browseAll('orders')
    const id = orders.records[0].id as string
    const [mac, body] = id.split('.') as [string, string]
    const otherKey = Buffer.from(JSON.stringify(['k', ['s', '1001']])).toString('base64url')
    const flipped = `${mac.slice(0, -1)}${mac.endsWith('0') ? '1' : '0'}.${body}`
    const attempts: Array<[string, string, string]> = [
      ['another key under the old signature', 'orders', `${mac}.${otherKey}`],
      ['an altered signature', 'orders', flipped],
      ['no signature', 'orders', body],
      ['issued for another table', 'unique_only', id],
    ]
    for (const [label, table, token] of attempts) {
      for (const path of ['record', 'changes', 'changes/preview']) {
        const payload = path === 'record' ? { id: token } : { changes: [{ op: 'delete', id: token }] }
        const r = await t.post(`${base}/tables/${table}/${path}`, payload)
        expect([label, path, r.status, errorOf(r)?.code]).toEqual([label, path, 400, 'VALIDATION'])
      }
    }
    // another login may read the table, but the identity was not issued to it
    const customers = await browseAll('customers')
    const foreign = await plain.post(`${base}/tables/customers/record`, { id: customers.records[0].id })
    expect([foreign.status, errorOf(foreign)?.code]).toEqual([400, 'VALIDATION'])
    const own = await browseAll('customers', plain)
    expect((await plain.post(`${base}/tables/customers/record`, { id: own.records[0].id })).status).toBe(200)
    expect(await admin(`SELECT COUNT(*) FROM \`${db}\`.orders`)).toEqual([['3']])
  })

  it('the server decides what an account may change', async () => {
    const own = await browseAll('orders', plain)
    const denied = await plain.post(`${base}/tables/orders/changes`, {
      changes: [{ op: 'delete', id: own.records[0].id }],
    })
    expect(denied.status).toBe(200)
    expect(denied.json.ok).toBe(false)
    expect(denied.json.results[0].error).toMatchObject({ engine: 'mysql', kind: 'permission', code: '1142' })
    const mine = await browseAll('unique_only', plain)
    const b = (mine.records as Json[]).find((r) => r.values[0] === 'b') as Json
    const allowed = await plain.post(`${base}/tables/unique_only/changes`, {
      changes: [{ op: 'update', id: b.id, set: [{ field: ['label'], value: 'by plain' }] }],
    })
    expect(allowed.json.ok).toBe(true)
    // a database the account has no grant on does not exist for it
    const other = await plain.get('/api/servers/1/tree?search=mysql')
    expect((other.json.nodes as Json[]).map((n) => n.label)).not.toContain('mysql')
  })

  it('the insert form describes what a new record takes', async () => {
    const r = await t.get(`${base}/tables/customers/insert-form`)
    expect(r.status).toBe(200)
    const byName = Object.fromEntries((r.json.fields as Json[]).map((f) => [f.path[0], f]))
    expect(byName.id).toMatchObject({ identity: 'by-default', initial: 'default', editable: true })
    expect(byName.full_name).toMatchObject({ generated: true, editable: false })
    expect(byName.email).toMatchObject({ initial: 'value', nullable: false })
    expect(byName.mood).toMatchObject({ initial: 'default' })
    expect(byName.born).toMatchObject({ initial: 'null', nullable: true })
  })

  it('what the engine cannot do is refused by capability', async () => {
    const cursor = await t.post(`${base}/tables/keyless/browse`, { page: { after: null, limit: 2 } })
    expect(cursor.status).toBe(404)
    expect(errorOf(cursor)).toMatchObject({ code: 'UNSUPPORTED', capability: 'paging.cursor' })
    const id = (await browseAll('orders')).records[0].id
    const replace = await t.post(`${base}/tables/orders/changes`, {
      changes: [{ op: 'replace', id, record: { status: 'x' } }],
    })
    expect(replace.status).toBe(404)
    expect(errorOf(replace)).toMatchObject({ code: 'UNSUPPORTED', capability: 'edit.replace' })
    const lang = await t.post(`${base}/execute`, { query: { language: 'sql:postgresql', text: 'select 1' } })
    expect([lang.status, errorOf(lang).code]).toEqual([400, 'VALIDATION'])
  })

  it('the pages of ports the engine does not have answer UNSUPPORTED, never a fault', async () => {
    const gets: Array<[string, string]> = [
      ['/api/servers/1/accounts', 'accounts'],
      ['/api/servers/1/activity', 'activity'],
      ['/api/servers/1/settings', 'settings'],
      [`${base}/maintenance`, 'maintenance'],
    ]
    // `status` and `replication` are addresses of the MySQL page services too: those answer
    for (const path of ['/api/servers/1/status', '/api/servers/1/replication']) {
      const r = await t.get(path)
      expect([path, errorOf(r)?.code]).not.toEqual([path, 'UNSUPPORTED'])
    }
    for (const [path, capability] of gets) {
      const r = await t.get(path)
      expect([path, r.status, errorOf(r)?.code, errorOf(r)?.capability]).toEqual([
        path,
        404,
        'UNSUPPORTED',
        capability,
      ])
    }
    const explain = await t.post(`${base}/explain`, { query: { language: SQL, text: 'select 1' } })
    expect([explain.status, errorOf(explain)?.code]).toEqual([404, 'UNSUPPORTED'])
    // the kinds of objects managed through forms: none
    const kinds = await t.get(`${base}/objects/kinds`)
    expect([kinds.status, kinds.json]).toEqual([200, { kinds: [] }])
    // the transfer page offers no dump and no import of the engine's own; the row formats are
    // the server's, written from the rows of a statement (1.4.0), so they are there
    const transfer = await t.get(`${base}/transfer/options`)
    expect(transfer.status).toBe(200)
    expect(transfer.json).toMatchObject({ dump: null, import: null })
    const bulk = (transfer.json.bulk ?? []) as Array<{ id: string }>
    expect(bulk.length).toBeGreaterThan(0)
    expect(bulk.filter((f) => !isRowFormat(f.id))).toEqual([])
  })
})

describe('definitions', () => {
  it('of a table, a view and the database are what the server shows', async () => {
    const table = await t.get(`${base}/tables/orders/definition`)
    expect(table.status).toBe(200)
    const [[, create]] = (await admin(`SHOW CREATE TABLE \`${db}\`.orders`)) as [[string, string]]
    expect(table.json).toEqual({ query: { language: SQL, text: `${create};\n` }, warnings: [] })
    expect(table.json.query.text).toContain('CONSTRAINT `orders_customer` FOREIGN KEY')

    const view = await t.get(`${base}/views/v_customers/definition`)
    const [[, createView]] = (await admin(`USE \`${db}\``, 'SHOW CREATE VIEW v_customers')) as [
      [string, string],
    ]
    expect(view.json.query.text).toBe(`${createView};\n`)

    const whole = await t.get(`${base}/definition`)
    expect(whole.status).toBe(200)
    expect(whole.json.query.text).toMatch(new RegExp(`^CREATE DATABASE \`${db}\``))
  })

  it('a routine or a trigger is named by reference, with a delimiter around its body', async () => {
    const proc = await t.get(
      `/api/servers/1/definition${q({ ref: [...dbRef(), { kind: 'procedure', name: 'p_two' }] })}`,
    )
    expect(proc.status).toBe(200)
    expect(proc.json.query.text).toMatch(/^DELIMITER \$\$\nCREATE .*PROCEDURE `p_two`\(\)\n/)
    expect(proc.json.query.text).toMatch(/END\$\$\nDELIMITER ;\n$/)
    const fn = await t.get(
      `/api/servers/1/definition${q({ ref: [...dbRef(), { kind: 'function', name: 'f_twice' }] })}`,
    )
    expect(fn.json.query.text).toContain('FUNCTION `f_twice`')
    const trigger = await t.get(
      `/api/servers/1/definition${q({
        ref: [...dbRef(), { kind: 'table', name: 'orders' }, { kind: 'trigger', name: 'orders_bi' }],
      })}`,
    )
    // MariaDB shows a trigger as it was written, MySQL without the database
    expect(trigger.json.query.text).toMatch(
      /TRIGGER (`[^`]+`\.)?`orders_bi` BEFORE INSERT ON (`[^`]+`\.)?`orders`/,
    )

    // the script the port writes is one the console splits back into the statement
    const again = await t.post(`${base}/execute`, {
      query: { language: SQL, text: `DROP PROCEDURE p_two;\n${proc.json.query.text}CALL p_two()` },
    })
    expect((again.json.statements as Json[]).map((s) => [s.type, s.error])).toEqual([
      ['DROP', null],
      ['CREATE', null],
      ['CALL', null],
    ])

    const missing = await t.get(`${base}/tables/no_such_table/definition`)
    expect(missing.status).toBe(404)
    expect(errorOf(missing)).toMatchObject({ code: 'ENGINE_ERROR', engine: 'mysql' })
    const column = await t.get(
      `/api/servers/1/definition${q({
        ref: [...dbRef(), { kind: 'table', name: 'orders' }, { kind: 'column', name: 'id' }],
      })}`,
    )
    expect(column.status).toBeGreaterThanOrEqual(400)
    expect(column.status).toBeLessThan(500)
    expect((await t.get('/api/servers/1/definition?ref=nope')).status).toBe(400)
  })
})

describe('one login, one set of connections', () => {
  it('the neutral API and the MySQL pages share the pool of the login', async () => {
    const solo = unique('p')
    await admin(
      `CREATE USER '${solo}'@'%' IDENTIFIED BY '${PASSWORD}'`,
      `GRANT SELECT ON \`${db}\`.* TO '${solo}'@'%'`,
    )
    const app = neutralApp()
    try {
      expect((await app.login(solo, PASSWORD)).status).toBe(200)
      const pages = async () => {
        expect((await app.get('/api/servers/1/navigation/tree')).status).toBe(200)
        const afterTree = await connectionsOf(solo)
        expect((await app.post('/api/servers/1/query', { db, sql: 'SELECT 1' })).status).toBe(200)
        return Math.max(afterTree, await connectionsOf(solo))
      }
      // what the MySQL pages hold open for a login whose requests come one after another (its user
      // link and its control link)
      let alone = 0
      for (let i = 0; i < 3; i++) alone = Math.max(alone, await pages())
      expect(alone).toBeGreaterThan(0)
      let both = 0
      for (let i = 0; i < 3; i++) {
        both = Math.max(both, await pages())
        expect((await app.get(`/api/servers/1/tree${q({ parent: dbRef() })}`)).status).toBe(200)
        both = Math.max(both, await connectionsOf(solo))
        expect((await app.post(`${base}/tables/orders/browse`, {})).status).toBe(200)
        both = Math.max(both, await connectionsOf(solo))
        const ran = await app.post(`${base}/execute`, { query: { language: SQL, text: 'SELECT 1' } })
        expect(ran.status).toBe(200)
        both = Math.max(both, await connectionsOf(solo))
      }
      // the neutral API adds none: a pool of its own would keep one more open
      expect(both).toBe(alone)
    } finally {
      await app.close()
      await admin(`DROP USER IF EXISTS '${solo}'@'%'`)
    }
  })
})
