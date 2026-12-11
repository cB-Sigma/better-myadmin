import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { scriptWithReport, snapshot } from '../../../../packages/pg-ddl/src/index.ts'
import { connect, rawQuery } from '../../../../tests/pg/support/client.ts'
import {
  KITCHEN_SINK,
  createFromTemplate,
  dropCreatedDatabases,
} from '../../../../tests/pg/support/database.ts'
import { type Json, PG, type PgApp, admin, pgApp, pgConfig, q, unique, until } from './support.ts'

/**
 * The engine-neutral API on a PostgreSQL server, over HTTP: the tree, descriptions, the record
 * pages with their filters and identities, change sets, the query console and definitions.
 */
const LANG = 'sql:postgresql'

let db: string
let t: PgApp
let plain: PgApp
let base: string
let dbPath: string

const dbRef = () => [{ kind: 'database', name: db }]
const schemaRef = (schema = 'app') => [...dbRef(), { kind: 'schema', name: schema }]
const errorOf = (r: { json: Json }) => r.json.error as Json
const run = async (app: PgApp, text: string, more: Json = {}, path = `${dbPath}/execute`) =>
  app.post(path, { query: { language: LANG, text }, ...more })
/** The values of one column of a browse page. */
const column = (page: Json, name: string): unknown[] => {
  const i = (page.columns as Json[]).findIndex((c) => c.name === name)
  return (page.records as Json[]).map((r) => r.values[i])
}

beforeAll(async () => {
  db = await createFromTemplate(KITCHEN_SINK)
  dbPath = `/api/servers/1/databases/${db}`
  base = `${dbPath}/schemas/app`
  t = pgApp()
  expect((await t.loginAs('super')).status).toBe(200)
  plain = pgApp()
  expect((await plain.loginAs('plain')).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await plain?.close()
  await dropCreatedDatabases()
})

describe('tree, search, completion, types', () => {
  it('walks server → database → schema → relations, paged and filtered', async () => {
    const top = await t.get('/api/servers/1/tree')
    expect(top.status).toBe(200)
    const dbs = (top.json.nodes as Json[]).map((n) => n.label)
    expect(dbs).toContain(db)
    expect(dbs).not.toContain('template0')
    const node = (top.json.nodes as Json[]).find((n) => n.label === db) as Json
    expect(node).toMatchObject({ kind: 'database', hasChildren: true, ref: { server: 1, path: dbRef() } })

    const schemas = await t.get(`/api/servers/1/tree${q({ parent: dbRef() })}`)
    const names = (schemas.json.nodes as Json[]).map((n) => n.label)
    expect(names).toEqual(expect.arrayContaining(['Mixed Case', 'app', 'audit', 'ext', 'public']))
    expect(names).not.toContain('pg_catalog')
    expect(names).not.toContain('information_schema')

    const page = await t.get(
      `/api/servers/1/tree${q({ parent: schemaRef(), kinds: 'table', pos: 2, limit: 3 })}`,
    )
    expect((page.json.nodes as Json[]).length).toBe(3)
    expect((page.json.nodes as Json[]).every((n) => n.kind === 'table')).toBe(true)
    expect(page.json.nodes[0].page.pos).toBe(2)
    const views = await t.get(`/api/servers/1/tree${q({ parent: schemaRef(), kinds: 'view,matview' })}`)
    const kinds = new Set((views.json.nodes as Json[]).map((n) => n.kind))
    expect([...kinds].sort()).toEqual(['matview', 'view'])
    const found = await t.get(`/api/servers/1/tree${q({ parent: schemaRef(), search: 'keyless' })}`)
    expect((found.json.nodes as Json[]).map((n) => n.label)).toEqual(['keyless'])
  })

  it('show_system_schemas lists the system schemas too', async () => {
    const sys = pgApp(pgConfig({ show_system_schemas: true }))
    try {
      await sys.loginAs('super')
      const schemas = await sys.get(`/api/servers/1/tree${q({ parent: dbRef() })}`)
      const names = (schemas.json.nodes as Json[]).map((n) => n.label)
      expect(names).toEqual(expect.arrayContaining(['app', 'pg_catalog', 'information_schema']))
    } finally {
      await sys.close()
    }
  })

  it('a malformed or unknown parent is refused cleanly', async () => {
    const bad = await t.get('/api/servers/1/tree?parent=%7Bnot-json')
    expect(bad.status).toBe(400)
    expect(errorOf(bad).code).toBe('VALIDATION')
    const gone = await t.get(
      `/api/servers/1/tree${q({ parent: [{ kind: 'database', name: 'bmah_no_such_db' }] })}`,
    )
    expect(gone.status).toBeGreaterThanOrEqual(400)
    expect(gone.status).toBeLessThan(500)
    expect(errorOf(gone).code).toBe('ENGINE_ERROR')
    expect(errorOf(gone).engine).toBe('postgresql')
  })

  it('search finds names below a scope', async () => {
    const r = await t.get(`/api/servers/1/search${q({ scope: dbRef(), text: 'custom', limit: 50 })}`)
    expect(r.status).toBe(200)
    const hits = (r.json.nodes as Json[]).map(
      (n) =>
        `${n.kind}:${n.ref.path
          .map((s: Json) => s.name)
          .slice(1)
          .join('.')}`,
    )
    expect(hits).toEqual(
      expect.arrayContaining(['table:app.customers', 'table:audit.customers', 'view:app.customer_totals']),
    )
    const tables = await t.get(
      `/api/servers/1/search${q({ scope: schemaRef(), text: 'custom', kinds: 'table' })}`,
    )
    expect((tables.json.nodes as Json[]).map((n) => n.label)).toEqual(['customers'])
  })

  it('completion names the containers and their fields', async () => {
    const r = await t.get(`${dbPath}/completion`)
    expect(r.status).toBe(200)
    const customers = (r.json.containers as Json[]).find(
      (c) => c.kind === 'table' && c.ref.path[1].name === 'app' && c.ref.path[2].name === 'customers',
    ) as Json
    expect(customers.fields).toEqual(expect.arrayContaining(['id', 'email', 'full_name']))
    expect((await t.get(`${base}/completion`)).status).toBe(200)
  })

  it('the type catalogue and one type', async () => {
    const r = await t.get(`${dbPath}/types`)
    const groups = r.json.groups as Json[]
    expect(groups.map((g) => g.label)).toEqual(expect.arrayContaining(['Numeric', 'Character']))
    const int = await t.get(`${dbPath}/types/describe?type=integer`)
    expect(int.json).toMatchObject({
      nativeType: 'integer',
      rep: 'integer',
      editor: 'number',
      alignRight: true,
    })
    const mood = await t.get(`${base}/types/describe${q({ type: 'app.mood' })}`)
    expect(mood.json.enumValues).toEqual(expect.arrayContaining(['happy', 'ok']))
    expect((await t.get(`${dbPath}/types/describe`)).status).toBe(400)
  })
})

describe('describe', () => {
  it('a table: fields, keys, relations, features', async () => {
    const r = await t.get(`${base}/tables/orders`)
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ kind: 'table', provenance: 'declared', ref: { server: 1 } })
    expect((r.json.fields as Json[]).map((f) => f.path[0])).toEqual(
      expect.arrayContaining(['id', 'customer_id', 'amount', 'placed_at']),
    )
    expect((r.json.keys as Json[]).some((k) => k.primary === true || k.kind === 'primary')).toBe(true)
    expect((r.json.relations as Json[]).length).toBeGreaterThan(0)
    expect(r.json.features).toEqual(expect.arrayContaining(['browse', 'insert', 'update', 'delete']))
  })

  it('views, materialised views and foreign tables answer under their own kind only', async () => {
    for (const [kinds, name, kind] of [
      ['views', 'customer_totals', 'view'],
      ['matviews', 'daily_sales', 'matview'],
      ['foreign-tables', 'remote_customers', 'foreign-table'],
    ] as const) {
      const r = await t.get(`${base}/${kinds}/${name}`)
      expect([name, r.status, r.json.kind]).toEqual([name, 200, kind])
    }
    const wrong = await t.get(`${base}/views/customers`)
    expect(wrong.status).toBe(404)
    expect(errorOf(wrong)).toMatchObject({ code: 'ENGINE_ERROR', kind: 'not-found', engine: 'postgresql' })
    const unknown = await t.get(`${base}/widgets/customers`)
    expect(unknown.status).toBe(404)
    const quoted = await t.get(`${dbPath}/schemas/${encodeURIComponent('Mixed Case')}/tables/select`)
    expect(quoted.status).toBe(200)
    expect((quoted.json.fields as Json[]).map((f) => f.path[0])).toContain('Column With Space')
  })

  it('resolves a container by its name alone, whatever its kind', async () => {
    for (const [name, kind] of [
      ['orders', 'table'],
      ['customer_totals', 'view'],
      ['daily_sales', 'matview'],
      ['remote_customers', 'foreign-table'],
    ] as const) {
      const r = await t.get(`${base}/containers/${name}`)
      expect([name, r.status, r.json.kind]).toEqual([name, 200, kind])
      expect(r.json.ref.path.at(-1)).toEqual({ kind, name })
      expect(r.json.ref.path).toHaveLength(3)
    }
    // an index or a sequence is not a record container; neither is a name that is not there
    expect((await t.get(`${base}/containers/nothing_here`)).status).toBe(404)
    // a container is below a schema in this engine: one level up there is none, and no route
    expect((await t.get(`${dbPath}/containers/orders`)).status).toBe(404)
    expect((await t.get(`${dbPath}/tables/orders`)).status).toBe(404)
    expect((await t.post(`${dbPath}/tables/orders/browse`, {})).status).toBe(404)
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
    expect(column(all.json, 'id')).toEqual(['12', '11', '10'])
    expect(all.json.count).toEqual({ value: 3, quality: 'exact' })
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
      filter: { field: ['active'], op: 'isTrue' },
    })
    expect(exact.json).toEqual({ value: 3, quality: 'exact' })
  })

  it('filters on every type group with the operators its type declares', async () => {
    const eu = { field: ['region'], op: 'eq', value: 'eu' }
    const cases: Array<[string, string, Json, number]> = [
      ['text eq', 'orders', eu, 2],
      ['text in', 'orders', { field: ['region'], op: 'in', values: ['eu', 'us'] }, 3],
      ['text like', 'customers', { field: ['first_name'], op: 'like', value: 'A%' }, 1],
      ['text ilike', 'customers', { field: ['first_name'], op: 'ilike', value: 'gra%' }, 1],
      ['text contains', 'customers', { field: ['last_name'], op: 'contains', value: 'ller' }, 1],
      ['text startsWith', 'customers', { field: ['last_name'], op: 'startsWith', value: 'Hop' }, 1],
      ['text regex', 'customers', { field: ['first_name'], op: 'regex', value: '^(Ada|Zo)' }, 2],
      ['null', 'orders', { field: ['external_ref'], op: 'isNull' }, 1],
      ['not null', 'orders', { field: ['external_ref'], op: 'isNotNull' }, 2],
      ['numeric gt', 'orders', { field: ['amount'], op: 'gt', value: '9.99' }, 2],
      ['numeric between', 'orders', { field: ['amount'], op: 'between', values: ['0.01', '10'] }, 2],
      ['integer ne', 'orders', { field: ['customer_id'], op: 'ne', value: '10' }, 1],
      ['boolean', 'customers', { field: ['active'], op: 'isFalse' }, 0],
      ['date lt', 'customers', { field: ['born'], op: 'lt', value: '1900-01-01' }, 1],
      ['timestamptz ge', 'orders', { field: ['placed_at'], op: 'ge', value: '2025-03-01 00:00:00+00' }, 2],
      ['enum eq', 'customers', { field: ['mood'], op: 'eq', value: 'happy' }, 1],
      ['array contains', 'customers', { field: ['tags'], op: 'arrayContains', value: '{math}' }, 1],
      ['array any', 'customers', { field: ['tags'], op: 'anyEq', value: 'ünï' }, 1],
      ['jsonb contains', 'customers', { field: ['attrs'], op: 'jsonContains', value: '{"vip": true}' }, 1],
      ['jsonb key', 'customers', { field: ['attrs'], op: 'hasKey', value: 'emoji' }, 1],
      ['and / or / not', 'orders', { and: [eu, { not: { field: ['status'], op: 'eq', value: 'void' } }] }, 1],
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
    const got: Array<[string, number | string]> = []
    for (const [label, table, filter] of cases) {
      const r = await t.post(`${base}/tables/${table}/browse`, { filter, count: 'exact' })
      got.push([label, r.status === 200 ? (r.json.records as Json[]).length : JSON.stringify(r.json)])
      if (r.status === 200) expect(r.json.count.value).toBe((r.json.records as Json[]).length)
    }
    expect(got).toEqual(cases.map(([label, , , n]) => [label, n]))
  })

  it('every operator a column type declares is accepted for that column', async () => {
    const described = await t.get(`${base}/tables/all_types`)
    const fields = described.json.fields as Json[]
    expect(fields.length).toBeGreaterThan(60)
    const failures: string[] = []
    let tested = 0
    for (const f of fields) {
      const info = await t.get(`${base}/types/describe${q({ type: f.nativeType })}`)
      if (info.status !== 200) {
        failures.push(`${f.path[0]} (${f.nativeType}): type not described: ${JSON.stringify(info.json)}`)
        continue
      }
      for (const o of info.json.operators as Json[]) {
        if (o.operands !== 0) continue
        tested++
        const r = await t.post(`${base}/tables/all_types/browse`, {
          filter: { field: f.path, op: o.op },
          count: 'none',
        })
        if (r.status !== 200) failures.push(`${f.path[0]} ${o.op}: ${JSON.stringify(r.json)}`)
      }
    }
    expect(failures).toEqual([])
    expect(tested).toBeGreaterThan(100)
  })

  it('an operator the type does not declare, or an unknown field, is a clean refusal', async () => {
    const op = await t.post(`${base}/tables/orders/browse`, {
      filter: { field: ['amount'], op: '<', value: '1' },
    })
    expect(op.status).toBe(400)
    const field = await t.post(`${base}/tables/orders/browse`, { filter: { field: ['nope'], op: 'isNull' } })
    expect(field.status).toBe(400)
    expect(JSON.stringify(field.json)).toContain('nope')
    const value = await t.post(`${base}/tables/orders/browse`, {
      filter: { field: ['amount'], op: 'eq', value: 'x' },
    })
    expect(value.status).toBe(400)
    expect(errorOf(value)).toMatchObject({ code: 'ENGINE_ERROR', engine: 'postgresql' })
    expect(errorOf(value).sqlstate).toBe('22P02')
    expect(errorOf(value).kind).toBe('invalid-value')
  })

  it('a raw filter runs in the language of the engine', async () => {
    const r = await t.post(`${base}/tables/orders/browse`, {
      filter: { raw: { language: LANG, text: "amount > 5 AND region = 'eu'" } },
    })
    expect(r.status).toBe(200)
    expect((r.json.records as Json[]).length).toBe(1)
    const bad = await t.post(`${base}/tables/orders/browse`, {
      filter: { raw: { language: LANG, text: 'amount >' } },
    })
    expect(bad.status).toBe(400)
    expect(errorOf(bad).code).toBe('ENGINE_ERROR')
  })

  it('truncated values are marked; the whole record comes from /record', async () => {
    const page = await t.post(`${base}/tables/customers/browse`, {
      sort: [{ field: ['id'], dir: 'asc' }],
      projection: [['id'], ['email'], ['avatar']],
      truncate: 5,
    })
    const first = page.json.records[0] as Json
    expect(first.values).toEqual(['10', 'Ada@E', { b64: '3q2+7wA=', bytes: 5 }])
    expect(first.truncated).toEqual([['email'], ['avatar']])
    const whole = await t.post(`${base}/tables/customers/record`, { id: first.id })
    expect(whole.status).toBe(200)
    const rec = whole.json.record as Json
    const values = JSON.stringify(rec.values)
    expect(values).toContain('Ada@Example.org')
    expect(values).toContain('3q2+7wD/')
    expect(rec.truncated).toBeUndefined()
    expect(rec.id).toBe(first.id)
  })
})

describe('record identities and change sets', () => {
  const browseAll = async (table: string, app = t) =>
    (await app.post(`${base}/tables/${table}/browse`, { count: 'none' })).json as Json

  it('edits a row by its primary key and answers it as stored', async () => {
    const before = await t.post(`${base}/tables/categories/browse`, {
      filter: { field: ['name'], op: 'eq', value: 'maths' },
    })
    const id = before.json.records[0].id as string
    const changes = [
      {
        op: 'update',
        id,
        set: [
          { field: ['name'], value: 'mathematics' },
          { field: ['position'], value: '7' },
        ],
      },
    ]
    const preview = await t.post(`${base}/tables/categories/changes/preview`, { changes })
    expect(preview.status).toBe(200)
    expect(preview.json.statements).toHaveLength(1)
    expect(preview.json.statements[0].language).toBe(LANG)
    expect(preview.json.statements[0].text).toMatch(/^UPDATE "app"\."categories"/)
    expect(preview.json.statements[0].params).toContain('mathematics')
    // a preview changes nothing
    expect(await admin('SELECT name FROM app.categories WHERE id = 2', [], db)).toEqual([['maths']])

    const done = await t.post(`${base}/tables/categories/changes`, { changes, returning: true })
    expect(done.status).toBe(200)
    expect(done.json).toMatchObject({ ok: true, atomicity: 'all' })
    expect(done.json.results[0].affected).toBe(1)
    expect(JSON.stringify(done.json.results[0].record.values)).toContain('mathematics')
    expect(done.json.executed[0].text).toMatch(/^UPDATE/)
    expect(await admin('SELECT name, position::text FROM app.categories WHERE id = 2', [], db)).toEqual([
      ['mathematics', '7'],
    ])
    // the identity of a keyed row survives its edit
    expect(done.json.results[0].id).toBe(id)
    expect(done.json.results[0].record.id).toBe(id)

    // what the server refuses comes back as its own error, and nothing is kept
    const refused = await t.post(`${base}/tables/categories/changes`, {
      changes: [{ op: 'update', id, set: [{ field: ['parent_id'], value: '999' }] }],
    })
    expect(refused.json.ok).toBe(false)
    expect(refused.json.results[0].error).toMatchObject({
      engine: 'postgresql',
      kind: 'constraint',
      sqlState: '23503',
    })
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
      returning: true,
    })
    expect(ins.status).toBe(200)
    expect(ins.json.ok).toBe(true)
    const ids = (ins.json.results as Json[]).map((r) => r.id)
    expect(ids.every((i) => typeof i === 'string')).toBe(true)
    const del = await t.post(`${base}/tables/unique_only/changes`, {
      changes: [{ op: 'delete', id: ids[0] }],
    })
    expect(del.json).toMatchObject({ ok: true })
    expect(await admin("SELECT code FROM app.unique_only WHERE code LIKE 'n%' ORDER BY 1", [], db)).toEqual([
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
    expect(err).toMatchObject({ engine: 'postgresql', kind: 'constraint', sqlState: '23505' })
    expect(await admin("SELECT count(*)::text FROM app.unique_only WHERE code = 'n3'", [], db)).toEqual([
      ['0'],
    ])
  })

  it('addresses one of two identical keyless rows, and notices that it changed', async () => {
    const page = await browseAll('keyless')
    const dups = (page.records as Json[]).filter((r) => r.values[1] === 'dup')
    expect(dups).toHaveLength(2)
    const [one, two] = dups as [Json, Json]
    expect(one.id).not.toBe(two.id)
    const upd = await t.post(`${base}/tables/keyless/changes`, {
      changes: [{ op: 'update', id: one.id, set: [{ field: ['c'], value: 'first' }] }],
    })
    expect(upd.json).toMatchObject({ ok: true })
    expect(upd.json.results[0].affected).toBe(1)
    expect(await admin("SELECT count(*)::text FROM app.keyless WHERE c = 'first'", [], db)).toEqual([['1']])
    // the old identity names a row that is no longer what it was
    const stale = await t.post(`${base}/tables/keyless/changes`, {
      changes: [{ op: 'update', id: one.id, set: [{ field: ['c'], value: 'again' }] }],
    })
    expect(stale.status).toBe(200)
    expect(stale.json.ok).toBe(false)
    expect(await admin("SELECT count(*)::text FROM app.keyless WHERE c = 'again'", [], db)).toEqual([['0']])
    const gone = await t.post(`${base}/tables/keyless/record`, { id: one.id })
    expect(gone.json).toEqual({ record: null })
    // the other duplicate is untouched and still addressable
    const other = await t.post(`${base}/tables/keyless/record`, { id: two.id })
    expect(other.json.record.values).toEqual(['1', 'dup', null])
    const del = await t.post(`${base}/tables/keyless/changes`, {
      changes: [{ op: 'delete', id: two.id }],
    })
    expect(del.json.ok).toBe(true)
    expect(await admin("SELECT count(*)::text FROM app.keyless WHERE b = 'dup'", [], db)).toEqual([['1']])
  })

  it('refuses an identity that was altered, or issued for another container or login', async () => {
    const orders = await browseAll('orders')
    const id = orders.records[0].id as string
    const [mac, body] = id.split('.') as [string, string]
    const otherKey = Buffer.from(JSON.stringify(['k', '1001'])).toString('base64url')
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
    expect(await admin('SELECT count(*)::text FROM app.orders', [], db)).toEqual([['3']])
  })

  it('the insert form describes what a new record takes', async () => {
    const r = await t.get(`${base}/tables/customers/insert-form`)
    expect(r.status).toBe(200)
    const byName = Object.fromEntries((r.json.fields as Json[]).map((f) => [f.path[0], f]))
    expect(byName.id).toMatchObject({ identity: 'always', editable: false })
    expect(byName.full_name).toMatchObject({ generated: true, editable: false })
    expect(byName.email).toMatchObject({ initial: 'value', nullable: false })
    expect(byName.mood).toMatchObject({ initial: 'default' })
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
    const lang = await run(t, 'select 1', {}, `${dbPath}/execute`)
    expect(lang.status).toBe(200)
    const sql = await t.post(`${dbPath}/execute`, { query: { language: 'mql', text: '{}' } })
    expect([sql.status, errorOf(sql).code]).toEqual([400, 'VALIDATION'])
  })
})

describe('a role that is not a superuser', () => {
  it('sees what it may, and is told what it may not', async () => {
    const scope = await plain.get('/api/servers/1')
    expect(scope.json.neutral.user).toBe('bma_plain')
    expect(scope.json.capabilities.isSuperUser).toBe(false)
    expect((await t.get('/api/servers/1')).json.capabilities.isSuperUser).toBe(true)
    const ok = await plain.post(`${base}/tables/customers/browse`, { projection: [['id']] })
    expect(ok.status).toBe(200)
    expect((ok.json.records as Json[]).length).toBe(3)
    const described = await plain.get(`${base}/tables/customers`)
    expect(described.status).toBe(200)
    expect(described.json.features).toContain('browse')
    expect(described.json.features).not.toContain('update')
    const denied = await plain.post(`${base}/tables/orders/browse`, {})
    expect(denied.status).toBe(403)
    expect(errorOf(denied)).toMatchObject({
      code: 'ENGINE_ERROR',
      kind: 'permission',
      sqlstate: '42501',
      engine: 'postgresql',
    })
    const id = ok.json.records[0].id
    const write = await plain.post(`${base}/tables/customers/changes`, {
      changes: [{ op: 'update', id, set: [{ field: ['first_name'], value: 'x' }] }],
    })
    expect(write.json.ok ?? false).toBe(false)
    expect(JSON.stringify(write.json)).toContain('42501')
    expect(await admin("SELECT count(*)::text FROM app.customers WHERE first_name = 'x'", [], db)).toEqual([
      ['0'],
    ])
    const script = await run(plain, 'CREATE TABLE app.nope (a int)')
    expect(script.json.statements[0].error).toMatchObject({ kind: 'permission', sqlState: '42501' })
  })
})

describe('definitions', () => {
  const ddl = async (scope: Parameters<typeof snapshot>[1], options = {}) => {
    const client = await connect({ database: db })
    try {
      const conn = {
        query: async (text: string, values: Array<string | null> = []) =>
          (await rawQuery(client, text, values)).rows,
      }
      return scriptWithReport(await snapshot(conn, scope), options)
    } finally {
      await client.end()
    }
  }

  it('of a relation, a schema and the database are what the definition writer makes', async () => {
    const table = await t.get(`${base}/tables/orders/definition`)
    expect(table.status).toBe(200)
    const expected = await ddl({ relation: { schema: 'app', name: 'orders' } })
    expect(table.json).toEqual({ query: { language: LANG, text: expected.sql }, warnings: expected.warnings })
    expect(table.json.query.text).toContain('CREATE TABLE app.orders')

    const view = await t.get(`${base}/views/customer_totals/definition`)
    expect(view.json.query.text).toBe(
      (await ddl({ relation: { schema: 'app', name: 'customer_totals' } })).sql,
    )

    const schema = await t.get(`${dbPath}/schemas/audit/definition`)
    expect(schema.json.query.text).toBe((await ddl({ schemas: ['audit'] })).sql)
    expect(schema.json.query.text).toContain('CREATE SCHEMA audit')

    const whole = await t.get(`${dbPath}/definition`)
    expect(whole.status).toBe(200)
    expect(whole.json.query.text).toBe((await ddl(undefined)).sql)
  })

  it('options reach the writer; a sequence is named by reference', async () => {
    const plainText = await t.get(`${base}/tables/orders/definition?owner=0&privileges=0&ifNotExists=1`)
    const expected = await ddl(
      { relation: { schema: 'app', name: 'orders' } },
      { owner: false, privileges: false, ifNotExists: true },
    )
    expect(plainText.json.query.text).toBe(expected.sql)
    expect(plainText.json.query.text).not.toBe(
      (await t.get(`${base}/tables/orders/definition`)).json.query.text,
    )
    const seq = await t.get(
      `/api/servers/1/definition${q({ ref: [...schemaRef(), { kind: 'sequence', name: 'order_no_seq' }] })}`,
    )
    expect(seq.status).toBe(200)
    expect(seq.json.query.text).toContain('CREATE SEQUENCE app.order_no_seq')
    const missing = await t.get(`${base}/tables/no_such_table/definition`)
    expect(missing.status).toBe(404)
    expect((await t.get(`${dbPath}/schemas/no_such_schema/definition`)).status).toBe(404)
  })
})

describe('the query console', () => {
  it('runs a script statement by statement and stops at the first error, with its place', async () => {
    const text = 'select id, email from app.customers order by id;\n  select 1 +;  select 2'
    const r = await run(t, text)
    expect(r.status).toBe(200)
    const [first, second] = r.json.statements as [Json, Json]
    expect(r.json.statements).toHaveLength(2)
    expect(r.json.skipped).toBe(1)
    expect(first).toMatchObject({
      index: 0,
      type: 'SELECT',
      effect: 'read',
      error: null,
      hasMore: false,
      affected: null,
    })
    expect((first.columns as Json[]).map((c) => c.name)).toEqual(['id', 'email'])
    expect((first.rows as unknown[][]).map((row) => row[0])).toEqual(['10', '11', '12'])
    expect(text.slice(first.start, first.end)).toBe(first.text)
    expect(text.slice(second.start, second.end)).toBe(second.text)
    expect(second.error).toMatchObject({ engine: 'postgresql', sqlState: '42601', kind: 'syntax' })
    // the place is zero-based, in the statement and in the script
    expect(second.error.message).toBe('syntax error at end of input')
    expect(second.error.position).toBe('select 1 +'.length)
    expect(text[second.error.scriptPosition]).toBe(';')
    expect(second.error.scriptPosition).toBe(second.start + second.error.position)

    const inside = await run(t, 'select 1 frm app.customers')
    const err = inside.json.statements[0].error as Json
    expect(err.message).toBe('syntax error at or near "app"')
    expect('select 1 frm app.customers'.slice(err.position, err.position + 3)).toBe('app')

    const all = await run(t, text, { onError: 'continue' })
    expect(all.json.statements).toHaveLength(3)
    expect(all.json.skipped).toBe(0)
    expect(all.json.statements[2].rows).toEqual([['2']])
  })

  it('a semantic error names its place too; quoted semicolons and dollar bodies do not split', async () => {
    const text = "select ';' as a, $x$;$x$ as b; select nope from app.customers"
    const r = await run(t, text)
    expect(r.json.statements).toHaveLength(2)
    expect(r.json.statements[0].rows).toEqual([[';', ';']])
    const err = r.json.statements[1].error as Json
    expect(err).toMatchObject({ sqlState: '42703' })
    expect(text.slice(err.scriptPosition, err.scriptPosition + 4)).toBe('nope')
  })

  it('limits a result that can be limited, pages it and reorders it', async () => {
    const text = 'select g as n, -g as m from generate_series(1, 50) g'
    const r = await run(t, text, { limit: 10 })
    const s = r.json.statements[0] as Json
    expect(s.rows).toHaveLength(10)
    expect(s).toMatchObject({ hasMore: true, paged: true })
    expect(s.rows[0]).toEqual(['1', '-1'])
    const next = await run(t, text, { limit: 10, offset: 45 })
    expect(next.json.statements[0].rows).toHaveLength(5)
    expect(next.json.statements[0].hasMore).toBe(false)
    const ordered = await run(t, text, { limit: 3, orderBy: [{ column: 'm', dir: 'asc' }] })
    expect((ordered.json.statements[0].rows as string[][]).map((row) => row[0])).toEqual(['50', '49', '48'])
  })

  it('reports rows affected, notices, and statements that change the tree', async () => {
    const name = unique('t')
    const r = await run(
      t,
      `create table app.${name} (id int primary key, v text);
       insert into app.${name} values (1, 'a'), (2, 'b');
       update app.${name} set v = 'c' where id > 5;
       do $$ begin raise notice 'hello %', 1; raise warning 'careful'; end $$;
       vacuum app.${name};
       drop table app.${name}`,
    )
    expect(r.status).toBe(200)
    const st = r.json.statements as Json[]
    expect(st.map((s) => [s.type, s.error?.message ?? null])).toEqual([
      ['CREATE', null],
      ['INSERT', null],
      ['UPDATE', null],
      ['DO', null],
      ['VACUUM', null],
      ['DROP', null],
    ])
    expect(st[0]).toMatchObject({ effect: 'structure', reloads: true, columns: null })
    expect(st[1]).toMatchObject({ effect: 'data', affected: 2, reloads: false })
    expect(st[2]?.affected).toBe(0)
    expect(st[3]?.notices).toEqual([
      expect.objectContaining({ level: 'info', message: 'hello 1' }),
      expect.objectContaining({ level: 'warning', message: 'careful' }),
    ])
    expect(st[5]?.reloads).toBe(true)
    expect(r.json.transaction).toBe('idle')
  })

  it('rows of one table with its key are editable through the change API', async () => {
    const r = await run(t, 'select code, label from app.unique_only order by code')
    const s = r.json.statements[0] as Json
    expect(s.editable).not.toBeNull()
    expect(s.editable.container.path).toEqual([...schemaRef(), { kind: 'table', name: 'unique_only' }])
    expect(s.editable.ids).toHaveLength((s.rows as unknown[]).length)
    const i = (s.rows as string[][]).findIndex((row) => row[0] === 'b')
    const upd = await t.post(`${base}/tables/unique_only/changes`, {
      changes: [{ op: 'update', id: s.editable.ids[i], set: [{ field: ['label'], value: 'from console' }] }],
    })
    expect(upd.json.ok).toBe(true)
    expect(await admin("SELECT label FROM app.unique_only WHERE code = 'b'", [], db)).toEqual([
      ['from console'],
    ])
    // a join, an expression or a result without the key is not
    for (const text of [
      'select label from app.unique_only',
      'select o.id, c.id from app.orders o join app.customers c on c.id = o.customer_id',
      'select 1',
    ]) {
      expect([(await run(t, text)).json.statements[0].editable, text]).toEqual([null, text])
    }
  })

  it('a tab keeps its session: transactions, settings and temporary tables stay', async () => {
    const tab = unique('tab')
    const a = await run(
      t,
      "begin; create temp table tt (a int); insert into tt values (1); set local application_name = 'x'",
      { tab },
    )
    expect(a.json).toMatchObject({ transaction: 'open', tab })
    expect((await run(t, 'select count(*) from tt', { tab })).json.statements[0].rows).toEqual([['1']])
    // another tab, and a run without one, do not see it
    const elsewhere = await run(t, 'select count(*) from tt', { tab: unique('tab') })
    expect(elsewhere.json.statements[0].error).toMatchObject({ sqlState: '42P01' })
    expect((await run(t, 'select count(*) from tt')).json.statements[0].error).toMatchObject({
      sqlState: '42P01',
    })
    const failed = await run(t, 'select 1/0', { tab })
    expect(failed.json.transaction).toBe('failed')
    expect((await run(t, 'select 1', { tab })).json.statements[0].error).toMatchObject({ sqlState: '25P02' })
    expect((await run(t, 'rollback', { tab })).json.transaction).toBe('idle')
    expect((await run(t, 'select 1', { tab })).json.statements[0].rows).toEqual([['1']])
    // closing the tab ends its session
    await run(t, 'create temp table kept (a int)', { tab })
    expect((await t.post('/api/servers/1/execute/close', { tab })).json).toEqual({ ok: true })
    expect((await run(t, 'select count(*) from kept', { tab })).json.statements[0].error).toMatchObject({
      sqlState: '42P01',
    })
    await t.post('/api/servers/1/execute/close', { tab })
  })

  it('the schema of the path is the search path of the run', async () => {
    const inSchema = await run(t, 'select count(*) from customers', {}, `${base}/execute`)
    expect(inSchema.json.statements[0].rows).toEqual([['3']])
    const outside = await run(t, 'select count(*) from customers')
    expect(outside.json.statements[0].error).toMatchObject({ sqlState: '42P01' })
  })

  it('cancels a running statement, by run and by tab', async () => {
    for (const how of ['runId', 'tab'] as const) {
      const name = unique(how)
      const started = Date.now()
      const running = run(t, 'select pg_sleep(30); select 1', { [how]: name })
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
      expect(r.json.statements[0].error).toMatchObject({ sqlState: '57014', kind: 'cancelled' })
      expect(r.json.skipped).toBe(1)
      if (how === 'tab') {
        // the session of the tab is still usable
        expect((await run(t, 'select 2', { tab: name })).json.statements[0].rows).toEqual([['2']])
        await t.post('/api/servers/1/execute/close', { tab: name })
      }
    }
    const nothing = await t.post('/api/servers/1/execute/cancel', { runId: 'nothing-runs' })
    expect(nothing.json).toEqual({ cancelled: false })
    expect((await t.post('/api/servers/1/execute/cancel', {})).status).toBe(400)
  })

  it('a database that does not exist is an error of the engine, not of the application', async () => {
    const r = await run(t, 'select 1', {}, '/api/servers/1/databases/bmah_no_such_db/execute')
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(r.status).toBeLessThan(500)
    expect(errorOf(r)).toMatchObject({ code: 'ENGINE_ERROR', engine: 'postgresql', sqlstate: '3D000' })
    // without a database in the path the run uses the maintenance database
    const top = await run(t, 'select current_database()', {}, '/api/servers/1/execute')
    expect(top.json.statements[0].rows).toEqual([['postgres']])
  })

  it('a result of rows has no documents', async () => {
    const r = await run(t, 'select 1')
    expect(r.json.statements[0]).toMatchObject({ documents: null, rows: [['1']] })
  })

  it(`reports the server it runs on (PostgreSQL ${PG.major})`, async () => {
    const r = await run(t, "select current_setting('server_version_num')::int / 10000")
    expect(r.json.statements[0].rows).toEqual([[String(PG.major)]])
  })
})
