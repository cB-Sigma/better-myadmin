import { TREE_ICONS } from '@bettermyadmin/engine-api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  KITCHEN_SINK,
  createFromTemplate,
  dropCreatedDatabases,
} from '../../../../tests/pg/support/database.ts'
import { PG_ROLES } from '../../../../tests/pg/support/target.ts'
import { type Json, type PgApp, admin, pgApp, pgConfig, q } from './support.ts'

/**
 * What the PostgreSQL pages need of the engine-neutral API beyond its first routes: page scopes,
 * a grouped tree with facts, definitions and properties of routines and types, a search over
 * every kind, the whole of a table's description, counted and exported query results, and the
 * parts of a login failure.
 */
const LANG = 'sql:postgresql'

let db: string
let t: PgApp
let plain: PgApp
let dbPath: string
let app: string

const dbRef = () => [{ kind: 'database', name: db }]
const schemaRef = (schema = 'app') => [...dbRef(), { kind: 'schema', name: schema }]
const obj = (kind: string, name: string, schema = 'app') => [...schemaRef(schema), { kind, name }]
const errorOf = (r: { json: Json }) => r.json.error as Json
const run = (a: PgApp, text: string, more: Json = {}, path = `${dbPath}/execute`) =>
  a.post(path, { query: { language: LANG, text }, ...more })
const tabs = (scope: Json): string[] => (scope.tabs as Json[]).map((x) => x.key)

beforeAll(async () => {
  db = await createFromTemplate(KITCHEN_SINK)
  dbPath = `/api/servers/1/databases/${db}`
  app = `${dbPath}/schemas/app`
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

describe('page scopes', () => {
  it('a database: tabs, features, encoding and collation', async () => {
    const r = await t.get(`${dbPath}/scope`)
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({
      level: 'namespace',
      kind: 'database',
      label: db,
      ref: { server: 1, path: dbRef() },
    })
    expect(tabs(r.json)).toEqual([
      'structure',
      'sql',
      'search',
      'export',
      'import',
      'definition',
      'designer',
      'operation',
      'privileges',
      'engine-extensions',
      'engine-compare',
    ])
    // the server level: what the connection may administer
    expect((await t.get('/api/servers/1')).json.neutral.adminTabs).toEqual([
      'status',
      'engine-activity',
      'rights',
      'engine-settings',
      'replication',
      'export',
    ])
    expect((await plain.get('/api/servers/1')).json.neutral.adminTabs).toContain('status')
    expect(r.json.features).toEqual(expect.arrayContaining(['open', 'alter', 'drop', 'create-child:schema']))
    expect(r.json.facts.encoding).toBe('UTF8')
    expect(typeof r.json.facts.collation).toBe('string')
    expect(typeof r.json.facts.owner).toBe('string')
    expect(Number(r.json.facts.bytes)).toBeGreaterThan(0)
  })

  it('a schema, by its path and by a reference', async () => {
    const r = await t.get(`${app}/scope`)
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ level: 'namespace', kind: 'schema', label: 'app' })
    expect(tabs(r.json)).toContain('definition')
    expect(r.json.features).toEqual(expect.arrayContaining(['create-child:table', 'drop']))
    expect(r.json.facts.comment).toContain('application')
    const same = await t.get(`/api/servers/1/scope${q({ ref: schemaRef() })}`)
    expect(same.json).toEqual(r.json)
    // a role that owns nothing here: the scope is there, the changing features are not
    const limited = await plain.get(`${app}/scope`)
    expect(limited.status).toBe(200)
    expect(limited.json.features).not.toContain('drop')
  })

  it('a table, a view and a table the role may not read', async () => {
    const table = await t.get(`${app}/tables/customers/scope`)
    expect(table.status).toBe(200)
    expect(table.json).toMatchObject({ level: 'container', kind: 'table', label: 'customers' })
    expect(tabs(table.json)).toEqual([
      'browse',
      'structure',
      'sql',
      'search',
      'insert',
      'export',
      'import',
      'definition',
      'privileges',
      'operation',
    ])
    expect(table.json.facts).toMatchObject({ comment: 'People who buy things' })
    expect(table.json.facts.owner).toBeTruthy()
    const view = await t.get(`${app}/views/customer_totals/scope`)
    expect(view.json.kind).toBe('view')
    expect(tabs(view.json)).toContain('browse')
    const wrongKind = await t.get(`${app}/views/customers/scope`)
    expect(wrongKind.status).toBe(404)
  })

  it('a sequence, a function and a type are objects with a properties tab', async () => {
    const seq = await t.get(`/api/servers/1/scope${q({ ref: obj('sequence', 'order_no_seq') })}`)
    expect(seq.status).toBe(200)
    expect(seq.json).toMatchObject({ level: 'object', kind: 'sequence' })
    expect(tabs(seq.json)).toEqual(['properties', 'definition'])
    expect(seq.json.facts.comment).toBe('Order numbers, in steps of five')
    const fn = await t.get(`/api/servers/1/scope${q({ ref: obj('function', 'add(a integer, b integer)') })}`)
    expect(fn.json).toMatchObject({ level: 'object', kind: 'function' })
    expect(tabs(fn.json)).toEqual(['properties', 'execute', 'definition'])
    const type = await t.get(`/api/servers/1/scope${q({ ref: obj('type', 'mood') })}`)
    expect(type.json).toMatchObject({ kind: 'type', facts: { comment: 'An enum' } })
    const none = await t.get(`/api/servers/1/scope${q({ ref: obj('type', 'no_such_type') })}`)
    expect(none.status).toBe(404)
    expect(errorOf(none).code).toBe('ENGINE_ERROR')
    expect((await t.get('/api/servers/1/scope?ref=%5B%5D')).status).toBe(400)
  })
})

describe('the tree: headings, facts, icons', () => {
  it('grouped: one heading per kind with its count', async () => {
    const r = await t.get(`/api/servers/1/tree${q({ parent: schemaRef(), grouped: '1' })}`)
    expect(r.status).toBe(200)
    const groups = r.json.nodes as Json[]
    expect(groups.map((g) => g.label)).toEqual([
      'Tables',
      'Views',
      'Materialized views',
      'Foreign tables',
      'Sequences',
      'Functions',
      'Procedures',
      'Types',
      // the schema has a collation and an operator: the kinds few schemas have are one heading
      'More objects',
    ])
    expect(groups.every((g) => g.kind === 'group' && g.icon === 'group')).toBe(true)
    for (const g of groups) {
      const kinds = (g.group.kinds as string[]).join(',')
      const children = await t.get(`/api/servers/1/tree${q({ parent: schemaRef(), kinds, limit: 1 })}`)
      const total = (children.json.nodes as Json[])[0]?.page.total ?? 0
      expect(g.group.count, g.label).toBe(total)
      expect(g.hasChildren).toBe(total > 0)
      expect(g.ref.path).toEqual(schemaRef())
    }
    expect(groups.find((g) => g.label === 'Procedures')?.group.count).toBe(2)
    // a schema without objects still has its headings, empty
    const empty = await t.get(`/api/servers/1/tree${q({ parent: schemaRef('ext'), grouped: '1' })}`)
    // (the extension kept there brings operators, which are the one further heading)
    expect((empty.json.nodes as Json[]).filter((n) => n.label !== 'More objects').length).toBe(8)
    // where there is one kind of child the flag changes nothing
    const dbs = await t.get(`/api/servers/1/tree${q({ grouped: '1' })}`)
    expect((dbs.json.nodes as Json[]).every((n) => n.kind === 'database')).toBe(true)
  })

  it('facts: owner, comment, rows and size on the nodes', async () => {
    const r = await t.get(`/api/servers/1/tree${q({ parent: schemaRef(), kinds: 'table', facts: '1' })}`)
    const customers = (r.json.nodes as Json[]).find((n) => n.label === 'customers') as Json
    expect(customers.facts.comment).toBe('People who buy things')
    expect(customers.facts.owner).toBeTruthy()
    expect(Number(customers.facts.bytes)).toBeGreaterThan(0)
    expect('rows' in customers.facts).toBe(true)
    const seqs = await t.get(
      `/api/servers/1/tree${q({ parent: schemaRef(), kinds: 'sequence', facts: '1' })}`,
    )
    const seq = (seqs.json.nodes as Json[]).find((n) => n.label === 'order_no_seq') as Json
    expect(seq.facts).toEqual({ owner: expect.any(String), comment: 'Order numbers, in steps of five' })
    const dbs = await t.get(`/api/servers/1/tree${q({ facts: '1', search: db })}`)
    expect((dbs.json.nodes as Json[])[0]?.facts).toMatchObject({ encoding: 'UTF8' })
    const schemas = await t.get(`/api/servers/1/tree${q({ parent: dbRef(), facts: '1' })}`)
    const node = (schemas.json.nodes as Json[]).find((n) => n.label === 'audit') as Json
    expect(node.facts.owner).toBe('bma_test')
    // without the flag a node carries none
    const bare = await t.get(`/api/servers/1/tree${q({ parent: schemaRef(), kinds: 'table' })}`)
    expect((bare.json.nodes as Json[]).every((n) => n.facts === undefined)).toBe(true)
  })

  it('every icon is a key of the documented set', async () => {
    const seen = new Set<string>()
    const walk = async (parent: Json[] | undefined, depth: number) => {
      const r = await t.get(`/api/servers/1/tree${q(parent === undefined ? { limit: 5 } : { parent })}`)
      for (const n of r.json.nodes as Json[]) {
        seen.add(n.icon)
        if (depth > 0 && depth < 3 && n.hasChildren) await walk(n.ref.path, depth + 1)
      }
    }
    // the databases of the server, then everything below the one of this test
    await walk(undefined, 0)
    await walk(dbRef(), 1)
    const grouped = await t.get(`/api/servers/1/tree${q({ parent: schemaRef(), grouped: '1' })}`)
    for (const n of grouped.json.nodes as Json[]) seen.add(n.icon)
    expect([...seen].filter((icon) => !(TREE_ICONS as readonly string[]).includes(icon))).toEqual([])
    expect(seen.size).toBeGreaterThan(8)
  })
})

describe('definitions of every kind the tree lists', () => {
  const definition = (ref: Json[]) => t.get(`/api/servers/1/definition${q({ ref })}`)

  it('functions, procedures, aggregates', async () => {
    const fn = await definition(obj('function', 'add(a integer, b integer)'))
    expect(fn.status).toBe(200)
    expect(fn.json.query.language).toBe(LANG)
    expect(fn.json.query.text).toMatch(/CREATE (OR REPLACE )?FUNCTION app\.add\(a integer, b integer\)/)
    expect(fn.json.query.text).toContain('adds; an old-style string body')
    expect(fn.json.query.text).not.toContain('a numeric')
    // the bare name: every overload
    const both = await definition(obj('function', 'add'))
    expect(both.json.query.text).toContain('a integer')
    expect(both.json.query.text).toContain('a numeric')
    const proc = await definition(obj('procedure', 'void_order(IN p_order integer, INOUT p_done boolean)'))
    expect(proc.status).toBe(200)
    expect(proc.json.query.text).toMatch(/CREATE (OR REPLACE )?PROCEDURE app\.void_order/)
    const agg = await definition(obj('function', 'product(numeric)'))
    expect(agg.status).toBe(200)
    expect(agg.json.query.text).toMatch(/CREATE AGGREGATE app\.product\(numeric\)/)
    const quoted = await definition(
      obj('function', 'My Func("the arg" text, "select" integer)', 'Mixed Case'),
    )
    expect(quoted.status).toBe(200)
    expect(quoted.json.query.text).toContain('"Mixed Case"."My Func"')
  })

  it('enum, domain, range and composite types; a sequence', async () => {
    const texts: Record<string, string> = {}
    for (const name of ['mood', 'email', 'float_range', 'address_t']) {
      const r = await definition(obj('type', name))
      expect(r.status, name).toBe(200)
      texts[name] = r.json.query.text
    }
    expect(texts.mood).toMatch(/CREATE TYPE app\.mood AS ENUM/)
    expect(texts.mood).toContain("'it''s complicated'")
    expect(texts.email).toMatch(/CREATE DOMAIN app\.email AS ext\.citext/)
    expect(texts.float_range).toMatch(/CREATE TYPE app\.float_range AS RANGE/)
    expect(texts.address_t).toMatch(/CREATE TYPE app\.address_t AS \(/)
    expect(texts.address_t).toContain('postal code')
    const seq = await definition(obj('sequence', 'order_no_seq'))
    expect(seq.status).toBe(200)
    expect(seq.json.query.text).toMatch(/CREATE SEQUENCE app\.order_no_seq/)
    const drop = await t.get(`/api/servers/1/definition${q({ ref: obj('type', 'mood'), drop: '1' })}`)
    expect(drop.json.query.text).toMatch(/DROP TYPE/)
  })

  it('nothing answers 500: what is not there is not found, what has no statement is unsupported', async () => {
    for (const ref of [
      obj('function', 'no_such(integer)'),
      obj('procedure', 'add(a integer, b integer)'),
      obj('type', 'no_such_type'),
      obj('sequence', 'no_such_seq'),
    ]) {
      const r = await definition(ref)
      expect(r.status, JSON.stringify(ref)).toBe(404)
      expect(errorOf(r)).toMatchObject({ code: 'ENGINE_ERROR', kind: 'not-found' })
    }
    for (const ref of [obj('collation', 'numeric_order'), obj('operator', '>>>'), obj('group', 'x')]) {
      const r = await definition(ref)
      expect(r.status, JSON.stringify(ref)).toBe(404)
      expect(errorOf(r)).toMatchObject({ code: 'UNSUPPORTED', capability: 'structure.definitions' })
    }
    // every object of the schema's list has a definition
    const all = await t.get(`/api/servers/1/tree${q({ parent: schemaRef(), limit: 1000 })}`)
    const failed: string[] = []
    // a node that stands for all objects of a kind opens their list and has no statement itself
    for (const n of (all.json.nodes as Json[]).filter((n) => n.kind !== 'object-group')) {
      const r = await definition(n.ref.path)
      if (r.status !== 200 || typeof r.json.query?.text !== 'string' || r.json.query.text === '') {
        failed.push(`${n.kind} ${n.label}: ${r.status}`)
      }
    }
    expect(failed).toEqual([])
    expect((all.json.nodes as Json[]).length).toBeGreaterThan(30)
  })
})

describe('properties of sequences, routines and types', () => {
  const properties = (ref: Json[]) => t.post(`${dbPath}/objects/properties`, { ref })
  const facts = (ref: Json[]) => t.post(`${dbPath}/objects/facts`, { ref })

  it('the kinds are listed once each; what is read of an object describes itself', async () => {
    const r = await t.get(`${dbPath}/objects/kinds`)
    const kinds = (r.json.kinds as Json[]).map((k) => k.kind as string)
    expect(kinds.slice(0, 4)).toEqual(['database', 'schema', 'extension', 'sequence'])
    expect(new Set(kinds).size).toBe(kinds.length)
    expect(kinds).toEqual(expect.arrayContaining(['function', 'type', 'table']))
    // a procedure has the form of functions: it is not listed again as a kind that is only read
    expect(kinds).not.toContain('procedure')
    const fn = (r.json.kinds as Json[]).find((k) => k.kind === 'function')
    expect(fn?.covers).toEqual(expect.arrayContaining(['procedure']))
    for (const ref of [
      obj('function', 'add(a integer, b integer)'),
      obj('type', 'mood'),
      obj('table', 'customers'),
    ]) {
      const read = await facts(ref)
      expect(read.status, JSON.stringify(read.json)).toBe(200)
      expect((read.json.properties as Json[]).length).toBeGreaterThan(5)
      for (const name of Object.keys(read.json.values)) {
        expect((read.json.properties as Json[]).map((p) => p.name)).toContain(name)
      }
    }
    // a kind there is nothing to read of
    const none = await facts(obj('sequence', 'order_no_seq'))
    expect(none.status).toBe(404)
    expect(errorOf(none).code).toBe('UNSUPPORTED')
  })

  it('a sequence', async () => {
    const r = await properties(obj('sequence', 'order_no_seq'))
    expect(r.status).toBe(200)
    expect(r.json.values).toMatchObject({
      dataType: 'bigint',
      start: '100',
      increment: '5',
      min: '100',
      max: '999999',
      cache: '10',
      cycle: 'true',
      comment: 'Order numbers, in steps of five',
      ownedBy: 'app.orders.order_no',
    })
    expect(r.json.values.owner).toBeTruthy()
    expect('lastValue' in r.json.values).toBe(true)
  })

  it('a function with defaults and a variadic argument, a set-returning one, a procedure, an aggregate', async () => {
    const fn = await facts(obj('function', 'add(a numeric, b numeric, VARIADIC rest numeric[])'))
    expect(fn.status).toBe(200)
    expect(fn.json.kind).toBe('function')
    expect(fn.json.values).toMatchObject({
      name: 'add',
      schema: 'app',
      routineKind: 'function',
      returns: 'numeric',
      returnsSet: 'false',
      identityArguments: 'a numeric, b numeric, VARIADIC rest numeric[]',
    })
    expect(fn.json.values.arguments).toContain('DEFAULT 1')
    expect(fn.json.values.args.list.map((a: Json) => a.map)).toEqual([
      { name: 'a', mode: 'i', type: 'numeric', hasDefault: 'false' },
      { name: 'b', mode: 'i', type: 'numeric', hasDefault: 'true' },
      { name: 'rest', mode: 'v', type: 'numeric[]', hasDefault: 'true' },
    ])
    expect(fn.json.values.definition).toMatch(/CREATE OR REPLACE FUNCTION app\.add/)
    expect(['immutable', 'stable', 'volatile']).toContain(fn.json.values.volatility)
    expect(['safe', 'restricted', 'unsafe']).toContain(fn.json.values.parallel)

    const table = await facts(obj('function', 'customer_orders(p_customer bigint)'))
    expect(table.json.values.returnsSet).toBe('true')
    expect(table.json.values.args.list.map((a: Json) => a.map.mode)).toEqual(['i', 't', 't', 't'])
    const out = await facts(obj('function', 'series(n integer, OUT i integer, OUT square integer)'))
    expect(out.json.values.args.list.map((a: Json) => `${a.map.mode}:${a.map.name}`)).toEqual([
      'i:n',
      'o:i',
      'o:square',
    ])

    const proc = await facts(obj('procedure', 'void_order(IN p_order integer, INOUT p_done boolean)'))
    expect(proc.json.kind).toBe('procedure')
    expect(proc.json.values).toMatchObject({
      routineKind: 'procedure',
      returns: null,
      comment: 'marks an order void',
    })
    expect(proc.json.values.args.list.map((a: Json) => a.map.mode)).toEqual(['i', 'b'])

    const agg = await facts(obj('function', 'product(numeric)'))
    expect(agg.json.values).toMatchObject({ routineKind: 'aggregate', definition: null })
    expect(agg.json.values.comment).toBe('the product of the values')

    // the kind of the reference is the routine's
    const wrong = await facts(obj('procedure', 'add(a integer, b integer)'))
    expect(wrong.status).toBe(404)
    expect(errorOf(wrong).kind).toBe('not-found')
  })

  it('an enum, a composite type, a domain and a range', async () => {
    const mood = await facts(obj('type', 'mood'))
    expect(mood.json.values).toMatchObject({ typeKind: 'enum', comment: 'An enum' })
    expect(mood.json.values.labels.list).toEqual(['sad', 'ok', 'happy', "it's complicated"])

    const address = await facts(obj('type', 'address_t'))
    expect(address.json.values.typeKind).toBe('composite')
    const attributes = address.json.values.attributes.list.map((a: Json) => a.map)
    expect(attributes.map((a: Json) => `${a.name} ${a.type}`)).toEqual([
      'street text',
      'city text',
      'zip character varying(12)',
      'geo point',
    ])
    expect(attributes[2].comment).toBe('postal code')

    const positive = await facts(obj('type', 'positive_int'))
    expect(positive.json.values).toMatchObject({
      typeKind: 'domain',
      base: 'integer',
      notNull: 'true',
      default: '1',
    })
    expect(positive.json.values.constraints.list[0].map.definition).toBe('CHECK (VALUE > 0)')
    const zip = await facts(obj('type', 'us_zip'))
    expect(zip.json.values.collation).toBe('C')
    expect(zip.json.values.constraints.list[0].map.name).toBe('us_zip_format')

    const range = await facts(obj('type', 'float_range'))
    expect(range.json.values).toMatchObject({
      typeKind: 'range',
      subtype: 'double precision',
      subtypeDiff: 'float8mi',
    })
    expect(range.json.values.multirange).toMatch(/float_multirange|float_range_multirange/)
    const none = await facts(obj('type', 'nope'))
    expect(none.status).toBe(404)
  })

  it('the definition of a routine through the object routes', async () => {
    const r = await t.post(`${dbPath}/objects/definition`, {
      ref: obj('function', 'add(a integer, b integer)'),
    })
    expect(r.status).toBe(200)
    expect(JSON.stringify(r.json)).toContain('FUNCTION app.add')
  })
})

describe('the whole of a table in its description', () => {
  it('triggers', async () => {
    const d = await t.get(`${app}/tables/customers`)
    const touch = (d.json.triggers as Json[]).find((x) => x.name === 'customers_touch') as Json
    expect(touch).toMatchObject({
      timing: 'before',
      events: ['insert', 'update'],
      forEachRow: true,
      enabled: true,
      comment: 'keeps updated_at',
    })
    expect(touch.routine).toContain('touch_updated_at()')
    expect(touch.definition).toMatch(/^CREATE TRIGGER customers_touch BEFORE INSERT OR UPDATE OF/)
    const audit = (d.json.triggers as Json[]).find((x) => x.name === 'customers_audit') as Json
    expect(audit.events).toEqual(['insert', 'update', 'delete', 'truncate'])
    expect(audit.timing).toBe('after')
    const view = await t.get(`${app}/views/customer_totals`)
    expect(view.json.triggers[0]).toMatchObject({ timing: 'instead of', events: ['insert'] })
  })

  it('partitions: strategy, key, parent, bounds and children', async () => {
    const events = await t.get(`${app}/tables/events`)
    expect(events.json.partitioning).toMatchObject({ strategy: 'range', key: 'RANGE (at)', parent: null })
    const children = events.json.partitioning.children as Json[]
    expect(children.map((c) => c.ref.path[2].name)).toEqual(['events_2024', 'events_2025', 'events_rest'])
    expect(children[0]?.bound).toMatch(/^FOR VALUES FROM \('2024-01-01/)
    expect(children[2]?.bound).toBe('DEFAULT')
    const sub = await t.get(`${app}/tables/events_2025`)
    expect(sub.json.partitioning).toMatchObject({ strategy: 'list', key: 'LIST (kind)' })
    expect(sub.json.partitioning.parent.path[2]).toEqual({ kind: 'table', name: 'events' })
    expect(sub.json.partitioning.children.length).toBe(2)
    const leaf = await t.get(`${app}/tables/events_2025_click`)
    expect(leaf.json.partitioning).toMatchObject({ strategy: null, key: null, children: [] })
    expect(leaf.json.partitioning.bound).toBe("FOR VALUES IN ('click', 'tap')")
    expect(leaf.json.inheritance).toEqual({ parents: [], children: [] })
    const hash = await t.get(`${app}/tables/shards`)
    expect(hash.json.partitioning.strategy).toBe('hash')
    const plainTable = await t.get(`${app}/tables/customers`)
    expect(plainTable.json.partitioning).toBeNull()
  })

  it('inheritance in both directions', async () => {
    const parent = await t.get(`${dbPath}/schemas/audit/tables/log`)
    expect(parent.json.inheritance.children.map((r: Json) => r.path[2].name)).toEqual(['log_detail'])
    expect(parent.json.partitioning).toBeNull()
    const child = await t.get(`${dbPath}/schemas/audit/tables/log_detail`)
    expect(child.json.inheritance.parents.map((r: Json) => r.path.map((s: Json) => s.name).slice(1))).toEqual(
      [['audit', 'log']],
    )
  })

  it('identity and generated columns, comments, storage', async () => {
    const d = await t.get(`${app}/tables/customers`)
    const field = (name: string) => (d.json.fields as Json[]).find((f) => f.path[0] === name) as Json
    expect(field('id')).toMatchObject({ identity: 'always', generatedKind: null })
    expect(field('full_name')).toMatchObject({
      generated: true,
      generatedKind: 'stored',
      identity: null,
      comment: 'first and last name, generated',
    })
    expect(field('full_name').generationExpression).toContain('first_name')
    expect(field('first_name')).toMatchObject({
      identity: null,
      generatedKind: null,
      generationExpression: null,
    })
    expect(d.json.comment).toBe('People who buy things')
    expect(d.json.storage).toMatchObject({ persistence: 'permanent', method: 'heap' })
    expect(d.json.storage.owner).toBeTruthy()
    expect(Number(d.json.storage.totalBytes)).toBeGreaterThan(0)
    expect(Number(d.json.storage.totalBytes)).toBeGreaterThanOrEqual(Number(d.json.storage.dataBytes))
    const orders = await t.get(`${app}/tables/orders`)
    expect((orders.json.fields as Json[]).find((f) => f.path[0] === 'id')?.identity).toBe('by-default')
  })
})

describe('types outside the search path', () => {
  it('a type of another schema is qualified in every scope, with a reference to its object', async () => {
    const typeRef = { server: 1, path: obj('type', 'mood') }
    // the schema's own scope puts the schema on the path: the name is qualified all the same
    const d = await t.get(`${app}/tables/customers`)
    const mood = (d.json.fields as Json[]).find((f) => f.path[0] === 'mood') as Json
    expect(mood.nativeType).toBe('app.mood')
    expect(mood.typeRef).toEqual(typeRef)
    const email = (d.json.fields as Json[]).find((f) => f.path[0] === 'email') as Json
    expect(email).toMatchObject({ nativeType: 'app.email', typeRef: { path: obj('type', 'email') } })
    expect((d.json.fields as Json[]).find((f) => f.path[0] === 'first_name')?.typeRef).toBeUndefined()

    const form = await t.get(`${app}/tables/customers/insert-form`)
    const formMood = (form.json.fields as Json[]).find((f) => f.path[0] === 'mood') as Json
    expect(formMood).toMatchObject({ nativeType: 'app.mood', typeRef })

    const page = await t.post(`${app}/tables/customers/browse`, { page: { offset: 0, limit: 1 } })
    const col = (page.json.columns as Json[]).find((c) => c.name === 'mood') as Json
    expect(col).toMatchObject({ nativeType: 'app.mood', typeRef })

    // a result of the console, in the schema's scope and in the database's
    for (const path of [`${app}/execute`, `${dbPath}/execute`]) {
      const r = await run(t, 'select mood, home, id from app.customers limit 1', {}, path)
      const columns = r.json.statements[0].columns as Json[]
      expect(columns[0], path).toMatchObject({ nativeType: 'app.mood', typeRef })
      expect(columns[1], path).toMatchObject({ nativeType: 'app.address_t' })
      expect(columns[2]?.typeRef, path).toBeUndefined()
    }
    // the name as sent is one `types/describe` knows in any scope
    for (const path of [dbPath, app, `${dbPath}/schemas/audit`]) {
      const info = await t.get(`${path}/types/describe?type=app.mood`)
      expect(info.json, path).toMatchObject({ rep: 'enum' })
      expect(info.json.enumValues).toContain('happy')
    }
    // an array of a defined type refers to the element's type
    const arrays = await run(t, 'select array[]::app.mood[] as moods')
    expect(arrays.json.statements[0].columns[0]).toMatchObject({ nativeType: 'app.mood[]', typeRef })
  })
})

describe('search over every kind', () => {
  const find = (params: Json) => t.get(`/api/servers/1/search${q(params)}`)
  const labels = (r: { json: Json }) => (r.json.nodes as Json[]).map((n) => `${n.kind}:${n.label}`)

  it('sequences, routines, types, partitions, schemas and databases by name', async () => {
    expect(labels(await find({ scope: dbRef(), text: 'order_no' }))).toContain('sequence:order_no_seq')
    expect(labels(await find({ scope: dbRef(), text: 'void_ord' }))).toEqual([
      'procedure:void_order(IN p_order integer, INOUT p_done boolean)',
    ])
    expect(labels(await find({ scope: dbRef(), text: 'mood', kinds: 'type' }))).toEqual(['type:mood'])
    expect(labels(await find({ scope: dbRef(), text: 'events_2025_cl' }))).toEqual([
      'table:events_2025_click',
    ])
    expect(labels(await find({ scope: dbRef(), text: 'audi', kinds: 'schema' }))).toEqual(['schema:audit'])
    const server = await find({ text: db })
    expect(labels(server)).toContain(`database:${db}`)
    const product = await find({ scope: schemaRef(), text: 'product' })
    expect((product.json.nodes as Json[])[0]).toMatchObject({
      kind: 'function',
      badges: [{ text: 'aggregate' }],
    })
  })

  it('columns, indexes and triggers when asked for', async () => {
    const bare = labels(await find({ scope: schemaRef(), text: 'full_name' }))
    expect(bare).toEqual([])
    const parts = await find({ scope: schemaRef(), text: 'full_name', parts: '1' })
    expect(labels(parts)).toContain('column:customers.full_name')
    const column = (parts.json.nodes as Json[]).find((n) => n.label === 'customers.full_name') as Json
    expect(column.ref.path).toEqual([...obj('table', 'customers'), { kind: 'column', name: 'full_name' }])
    expect(labels(await find({ scope: schemaRef(), text: 'lower_email', kinds: 'index' }))).toEqual([
      'index:customers.customers_lower_email_idx',
    ])
    expect(labels(await find({ scope: dbRef(), text: 'customers_touch', parts: '1' }))).toEqual([
      'trigger:customers.customers_touch',
    ])
  })

  it('comments, marked as such', async () => {
    expect(labels(await find({ scope: dbRef(), text: 'buy things' }))).toEqual([])
    const r = await find({ scope: dbRef(), text: 'buy things', comments: '1' })
    expect(r.json.nodes).toHaveLength(1)
    expect(r.json.nodes[0]).toMatchObject({
      kind: 'table',
      label: 'customers',
      match: 'comment',
      facts: { comment: 'People who buy things' },
    })
    const byName = await find({ scope: schemaRef(), text: 'customers', kinds: 'table', comments: '1' })
    expect((byName.json.nodes as Json[]).find((n) => n.label === 'customers')?.match).toBeUndefined()
    const column = await find({ scope: schemaRef(), text: 'postal code', parts: '1', comments: '1' })
    // an attribute of a composite type is no column of a relation
    expect(labels(column)).toEqual([])
    const generated = await find({
      scope: schemaRef(),
      text: 'last name, generated',
      parts: '1',
      comments: '1',
    })
    expect(generated.json.nodes[0]).toMatchObject({
      kind: 'column',
      label: 'customers.full_name',
      match: 'comment',
    })
    const index = await find({ scope: schemaRef(), text: 'case-insensitive', kinds: 'index', comments: '1' })
    expect(labels(index)).toEqual(['index:customers.customers_lower_email_idx'])
    const schema = await find({ scope: dbRef(), text: 'application', kinds: 'schema', comments: '1' })
    expect(schema.json.nodes[0]).toMatchObject({ kind: 'schema', label: 'app', match: 'comment' })
  })

  it('pages, and says whether there are more', async () => {
    const all = await find({ scope: schemaRef(), text: 'e', limit: 500 })
    const names = labels(all)
    expect(names.length).toBeGreaterThan(12)
    expect(all.json.more).toBe(false)
    const first = await find({ scope: schemaRef(), text: 'e', limit: 5 })
    expect(labels(first)).toEqual(names.slice(0, 5))
    expect(first.json.more).toBe(true)
    const second = await find({ scope: schemaRef(), text: 'e', limit: 5, pos: 5 })
    expect(labels(second)).toEqual(names.slice(5, 10))
    const last = await find({ scope: schemaRef(), text: 'e', limit: 5, pos: names.length - 2 })
    expect(labels(last)).toEqual(names.slice(-2))
    expect(last.json.more).toBe(false)
  })
})

describe('query results: counted and exported whole', () => {
  it('count: the rows of a paged result', async () => {
    const r = await run(t, 'select g from generate_series(1, 2345) g', { limit: 100, count: true })
    const s = r.json.statements[0] as Json
    expect(s).toMatchObject({ paged: true, hasMore: true, total: 2345, totalError: null })
    expect(s.rows).toHaveLength(100)
    const later = await run(t, 'select g from generate_series(1, 2345) g', {
      limit: 100,
      offset: 2300,
      count: true,
    })
    expect(later.json.statements[0]).toMatchObject({ hasMore: false, total: 2345 })
    expect(later.json.statements[0].rows).toHaveLength(45)
    // a result that fits is counted without a second statement
    const small = await run(t, 'select 1 union all select 2', { count: true })
    expect(small.json.statements[0].total).toBe(2)
    // not asked for: the member is not there; a statement that changes is never run twice
    const none = await run(t, 'select 1')
    expect('total' in none.json.statements[0]).toBe(false)
    const write = await run(
      t,
      'create temp table bma_count_probe (a int); insert into bma_count_probe values (1) returning a',
      {
        count: true,
      },
    )
    expect(write.json.statements.map((x: Json) => x.total)).toEqual([null, null])
    expect(write.json.statements[1].paged).toBe(false)
    // each statement of a script has its own
    const two = await run(t, 'select * from generate_series(1, 30); select * from generate_series(1, 7)', {
      limit: 5,
      count: true,
    })
    expect(two.json.statements.map((x: Json) => x.total)).toEqual([30, 7])
  })

  it('a count inside an open transaction leaves it open', async () => {
    const tab = `count_${process.pid}`
    await run(t, 'begin', { tab })
    const r = await run(t, 'select * from generate_series(1, 50)', { tab, limit: 10, count: true })
    expect(r.json.statements[0].total).toBe(50)
    expect(r.json.transaction).toBe('open')
    await run(t, 'rollback', { tab })
    await t.post('/api/servers/1/execute/close', { tab })
  })

  it('export: a whole result as CSV and as JSON through a ticket', async () => {
    const options = await t.get(`${dbPath}/transfer/options`)
    expect(options.json.resultFormats).toEqual(expect.arrayContaining(['csv', 'json']))
    const text = `select g as n, g::text || ' "x"' as label, g % 2 = 0 as even, null::text as nothing,
                         jsonb_build_object('g', g) as doc, (g * 1.5)::numeric as amount
                    from generate_series(1, 3000) g order by g`
    const download = async (format: string) => {
      const ticket = await t.post(`${dbPath}/export`, {
        kind: 'bulk',
        source: { query: { language: LANG, text } },
        format,
        ...(format === 'csv' ? { options: { header: 'true' } } : {}),
        filename: 'result',
      })
      expect(ticket.status, JSON.stringify(ticket.json)).toBe(200)
      const r = await t.get(`/api/servers/1/transfer/download/${ticket.json.id}`)
      // the helper has read a JSON answer already
      return {
        ticket: ticket.json as Json,
        response: r.res,
        body: r.text as string,
        parsed: r.json as unknown,
      }
    }
    const csv = await download('csv')
    expect(csv.ticket).toMatchObject({ filename: 'result.csv', mimeType: 'text/csv' })
    const lines = csv.body.trimEnd().split('\n')
    expect(lines).toHaveLength(3001)
    expect(lines[0]).toBe('n,label,even,nothing,doc,amount')
    expect(lines[3000]).toMatch(/^3000,/)

    const json = await download('json')
    expect(json.ticket).toMatchObject({ filename: 'result.json', mimeType: 'application/json' })
    expect(json.response.headers.get('content-disposition')).toContain('result.json')
    const rows = json.parsed as Json[]
    expect(rows).toHaveLength(3000)
    expect(rows[0]).toEqual({ n: 1, label: '1 "x"', even: false, nothing: null, doc: { g: 1 }, amount: 1.5 })
    expect(rows[2999]?.n).toBe(3000)

    const empty = await t.post(`${dbPath}/export`, {
      kind: 'bulk',
      source: { query: { language: LANG, text: 'select 1 as a where false' } },
      format: 'json',
    })
    const none = await t.get(`/api/servers/1/transfer/download/${empty.json.id}`)
    expect(none.json).toEqual([])

    // a statement that fails before a row: a JSON error, not a broken file
    const bad = await t.post(`${dbPath}/export`, {
      kind: 'bulk',
      source: { query: { language: LANG, text: 'select * from app.no_such_table' } },
      format: 'json',
    })
    const failed = await t.get(`/api/servers/1/transfer/download/${bad.json.id}`)
    expect(failed.status).toBe(404)
    expect(errorOf(failed)).toMatchObject({ code: 'ENGINE_ERROR', sqlstate: '42P01' })
  })
})

describe('a login the server refuses', () => {
  it('carries the SQLSTATE, the detail and the hint apart from the message', async () => {
    const a = pgApp()
    try {
      await a.get('/api/auth/state')
      const r = await a.post('/api/auth/login', {
        server: 1,
        username: PG_ROLES.plain.user,
        password: 'not-the-password',
      })
      expect(r.status).toBe(403)
      const e = errorOf(r)
      expect(e).toMatchObject({ code: 'FORBIDDEN', engine: 'postgresql', kind: 'auth', sqlstate: '28P01' })
      expect(e.serverMessage).toContain('password authentication failed')
      expect(e.message).toContain(e.serverMessage)
    } finally {
      await a.close()
    }
  })

  it('hide_connection_errors sends none of it', async () => {
    const a = pgApp(pgConfig({ hide_connection_errors: true }))
    try {
      await a.get('/api/auth/state')
      const r = await a.post('/api/auth/login', {
        server: 1,
        username: PG_ROLES.plain.user,
        password: 'not-the-password',
      })
      expect(r.status).toBe(403)
      const e = errorOf(r)
      expect(e.sqlstate).toBeUndefined()
      expect(e.serverMessage).toBeUndefined()
      expect(e.detail).toBeUndefined()
    } finally {
      await a.close()
    }
  })
})

describe('recently opened and favourite objects', () => {
  const mark = (kind: string, name: string): Json => ({
    path: obj(kind, name),
    kind,
    label: name,
    icon: kind,
  })
  const labels = (list: Json[]) => list.map((m) => m.label)

  for (const [where, config, persistent] of [
    ['the session', {}, false],
    ['the local store', { DataDir: ':memory:' }, true],
  ] as const) {
    it(`kept in ${where}, per login`, async () => {
      const a = pgApp(pgConfig({}, { ...config, NumRecentTables: 2, NumFavoriteTables: 2 }))
      const b = pgApp(a.deps.cfg)
      try {
        await a.loginAs('super')
        await b.loginAs('plain')
        const m = '/api/servers/1/marks'
        expect((await a.get(m)).json).toEqual({
          recent: [],
          favorites: [],
          limits: { recent: 2, favorites: 2 },
          persistent,
        })
        // the newest is first, an object opened again moves up, the list keeps its limit
        await a.post(`${m}/recent`, mark('table', 'customers'))
        await a.post(`${m}/recent`, mark('table', 'orders'))
        await a.post(`${m}/recent`, mark('function', 'add(a integer, b integer)'))
        const again = await a.post(`${m}/recent`, mark('table', 'orders'))
        expect(labels(again.json.recent)).toEqual(['orders', 'add(a integer, b integer)'])
        expect(again.json.recent[0]).toEqual(mark('table', 'orders'))
        // favourites: marked, unmarked, refused beyond the limit, reordered as a whole
        await a.post(`${m}/favorites`, mark('table', 'customers'))
        await a.post(`${m}/favorites`, mark('view', 'active_customers'))
        const full = await a.post(`${m}/favorites`, mark('table', 'orders'))
        expect(labels(full.json.favorites)).toEqual(['customers', 'active_customers'])
        const off = await a.post(`${m}/favorites`, { ...mark('table', 'customers'), on: false })
        expect(labels(off.json.favorites)).toEqual(['active_customers'])
        const put = await a.req('PUT', `${m}/favorites`, {
          favorites: [mark('table', 'orders'), mark('view', 'active_customers'), mark('table', 'orders')],
        })
        expect(labels(put.json.favorites)).toEqual(['orders', 'active_customers'])
        expect(labels((await a.get(m)).json.favorites)).toEqual(['orders', 'active_customers'])
        // another login has its own lists
        expect((await b.get(m)).json).toMatchObject({ recent: [], favorites: [] })
        // a reference that is not the engine's shape is refused
        const bad = await a.post(`${m}/recent`, {
          path: [{ kind: 'table', name: 'x' }],
          kind: 'table',
          label: 'x',
        })
        expect(bad.status).toBe(400)
        expect((await a.req('DELETE', `${m}/recent`)).json.recent).toEqual([])
      } finally {
        await a.close()
        await b.close()
      }
    })
  }
})

describe('a console tab that is left alone', () => {
  it('says when its session ends, is kept while its page says so, and is told what it lost', async () => {
    const a = pgApp(pgConfig({}, { ConsoleIdleTimeout: 60, ConsoleTransactionIdleTimeout: 600 }))
    try {
      await a.loginAs('super')
      const scope = (await a.get('/api/servers/1')).json
      expect(scope.neutral.console).toEqual({ idleTimeout: 60, transactionIdleTimeout: 600 })
      const consoles = a.deps.engines.consoles
      const tab = `tab-${process.pid}`
      const keep = () => a.post('/api/servers/1/execute/keep-alive', { tab })
      const left = (r: { json: Json }) => (Date.parse(r.json.idleExpiresAt) - Date.now()) / 1000

      expect((await keep()).json).toEqual({
        alive: false,
        transaction: null,
        idleExpiresAt: null,
        expired: false,
      })
      const plain = await run(a, 'create temp table kept_tab (n int)', { tab })
      expect(plain.json.transaction).toBe('idle')
      expect(left(plain)).toBeGreaterThan(50)
      expect(left(plain)).toBeLessThanOrEqual(60)
      // a run without a tab has no session to lose
      expect((await run(a, 'select 1')).json.idleExpiresAt).toBeNull()

      const open = await run(a, 'begin; insert into kept_tab values (1)', { tab })
      expect(open.json.transaction).toBe('open')
      expect(left(open)).toBeGreaterThan(590)
      const kept = await keep()
      expect(kept.json).toMatchObject({ alive: true, transaction: 'open', expired: false })
      expect(left(kept)).toBeGreaterThan(590)

      // two minutes on: beyond the plain limit, within the one of a transaction
      consoles.evictIdle(Date.now() + 120_000)
      expect((await run(a, 'select count(*) from kept_tab', { tab })).json.statements[0].rows).toEqual([
        ['1'],
      ])

      // eleven minutes on: the session is ended, the transaction rolled back
      consoles.evictIdle(Date.now() + 660_000)
      expect((await keep()).json).toEqual({
        alive: false,
        transaction: null,
        idleExpiresAt: null,
        expired: true,
      })
      const told = await run(a, 'commit', { tab })
      expect(told.status).toBe(409)
      expect(errorOf(told)).toMatchObject({ code: 'CONSOLE_EXPIRED', transactionRolledBack: true })
      // told once: the tab then starts anew, without the table of the old session
      const anew = await run(a, 'select count(*) from kept_tab', { tab })
      expect(anew.status).toBe(200)
      expect(anew.json.statements[0].error).toMatchObject({ sqlState: '42P01' })

      // a session without a transaction ends without a word
      consoles.evictIdle(Date.now() + 120_000)
      expect((await keep()).json).toMatchObject({ alive: false, expired: false })
      expect((await run(a, 'select 1', { tab })).status).toBe(200)
    } finally {
      await a.close()
    }
  })
})

describe('the limit of an exact count', () => {
  it('is the configured one, and the answer says so', async () => {
    const count = async (app: PgApp, body: Json = {}) =>
      (await app.post(`${app0}/tables/orders/count`, body)).json
    const app0 = `${dbPath}/schemas/app`
    const scope = (await t.get('/api/servers/1')).json
    expect(scope.neutral.exactCountLimit).toBe(50000)
    const exact = await count(t)
    expect(exact).toMatchObject({ quality: 'exact', exactLimit: 50000 })
    // a mode that was asked for chose nothing
    expect((await count(t, { mode: 'exact' })).exactLimit).toBeUndefined()
    const low = pgApp(pgConfig({}, { ExactCountLimit: 1 }))
    try {
      await low.loginAs('super')
      await admin('ANALYZE app.orders', undefined, db)
      expect((await low.get('/api/servers/1')).json.neutral.exactCountLimit).toBe(1)
      const estimated = await count(low)
      expect(estimated).toMatchObject({ quality: 'estimated', exactLimit: 1 })
      expect(estimated.value).toBeGreaterThan(1)
      // a page that does not hold every record asks for the count
      const browse = await low.post(`${app0}/tables/orders/browse`, { page: { offset: 0, limit: 1 } })
      expect(browse.json.count).toMatchObject({ quality: 'estimated', exactLimit: 1 })
    } finally {
      await low.close()
    }
  })
})

describe('a comment after the last word of a statement', () => {
  it('is sent with it, limited or not, and the place of an error is still the statement’s', async () => {
    const mark = `bma-mark-${process.pid}`
    const seen = async (text: string) => {
      const running = run(t, text)
      let query: string | null = null
      for (let i = 0; i < 60 && query === null; i++) {
        const rows = await admin(
          "SELECT query FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1 AND pid <> pg_backend_pid()",
          [`%${mark}%`],
        )
        query = rows[0]?.[0] ?? null
        if (query === null) await new Promise((r) => setTimeout(r, 50))
      }
      const r = await running
      expect(r.json.statements[0].error).toBeNull()
      return { query, statement: r.json.statements[0] as Json }
    }
    // a query that is limited
    const paged = await seen(`select pg_sleep(0.8) as s /* ${mark} */`)
    expect(paged.statement.paged).toBe(true)
    expect(paged.query).toContain(`/* ${mark} */`)
    expect(paged.statement.text).toBe(`select pg_sleep(0.8) as s /* ${mark} */`)
    // a statement that is sent as it is, with its terminator after the comment
    const plainly = await seen(`do $$ begin perform pg_sleep(0.8); end $$ /* ${mark} */;`)
    expect(plainly.query).toContain(`/* ${mark} */`)
    // the comment does not move the place of an error
    const bad = await run(t, `select nope_${process.pid} /* ${mark} */`)
    expect(bad.json.statements[0].error).toMatchObject({ sqlState: '42703', position: 7, scriptPosition: 7 })
    // two statements: each keeps its own
    const two = await run(t, 'select 1 /* one */; select 2 -- two')
    expect(two.json.statements.map((s: Json) => s.text)).toEqual(['select 1 /* one */', 'select 2 -- two'])
    expect(two.json.statements.map((s: Json) => s.rows)).toEqual([[['1']], [['2']]])
  })
})

describe('what can be done with a node, and what a table is', () => {
  it('tree nodes carry the actions of their kind', async () => {
    const grouped = await t.get(`/api/servers/1/tree${q({ parent: schemaRef(), grouped: '1' })}`)
    const heading = (kind: string) =>
      (grouped.json.nodes as Json[]).find((n) => (n.group?.kinds as string[] | undefined)?.includes(kind))
    expect(heading('sequence')?.actions).toEqual(['create'])
    const seqs = await t.get(`/api/servers/1/tree${q({ parent: schemaRef(), kinds: 'sequence' })}`)
    expect(seqs.json.nodes[0].actions).toEqual(expect.arrayContaining(['alter', 'drop']))
    expect(seqs.json.nodes[0].actions).not.toContain('create')
    const dbs = await t.get('/api/servers/1/tree')
    expect((dbs.json.nodes as Json[]).find((n) => n.label === db)?.actions).toEqual(
      expect.arrayContaining(['alter', 'drop']),
    )
  })

  it('what a table is, read: owner, storage, partitioning, size', async () => {
    const r = await t.post(`${dbPath}/objects/facts`, { ref: obj('table', 'customers') })
    expect((r.json.properties as Json[]).map((p) => p.name)).toEqual(
      expect.arrayContaining(['owner', 'comment', 'persistence', 'tablespace', 'options', 'rowSecurity']),
    )
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json.kind).toBe('table')
    expect(r.json.values).toMatchObject({
      name: 'customers',
      schema: 'app',
      comment: 'People who buy things',
      persistence: 'permanent',
      accessMethod: 'heap',
      partitioned: 'false',
      partitionOf: null,
    })
    expect(r.json.values.owner).toBeTruthy()
    expect(Number(r.json.values.bytes)).toBeGreaterThan(0)
    const missing = await t.post(`${dbPath}/objects/facts`, { ref: obj('table', 'no_such_table') })
    expect(missing.status).toBe(404)
  })

  it('a statement about an object is written, not run: a call, a query of a table', async () => {
    const statement = (ref: Json[], action: string, values?: Json[]) =>
      t.post(`${dbPath}/objects/statement`, { ref, action, ...(values !== undefined ? { values } : {}) })
    const fn = obj('function', 'add(a integer, b integer)')
    const read = await t.post(`${dbPath}/objects/facts`, { ref: fn })
    expect((read.json.values.args.list as Json[]).map((a) => a.map.hasDefault)).toEqual(['false', 'false'])
    const call = await statement(fn, 'invoke', [{ value: "4'" }, { value: null }])
    expect(call.status, JSON.stringify(call.json)).toBe(200)
    expect(call.json.statements).toEqual([
      { language: 'sql:postgresql', text: `SELECT * FROM "app"."add"('4'''::integer, NULL::integer);` },
    ])
    // more values than the routine takes, an argument without a default left out
    expect((await statement(fn, 'invoke', [{ value: '1' }, { value: '2' }, { value: '3' }])).status).toBe(400)
    const select = await statement(obj('table', 'customers'), 'select')
    expect(select.json.statements[0].text).toBe('SELECT * FROM "app"."customers"')
    // an action the object has none for, an action that is not one, an object that is not there
    expect((await statement(obj('table', 'customers'), 'refresh')).status).toBe(404)
    expect((await statement(obj('table', 'customers'), 'invoke')).status).toBe(404)
    expect((await statement(fn, 'drop')).status).toBe(400)
    expect((await statement(obj('function', 'no_such(a integer)'), 'invoke')).status).toBe(404)
  })
})

describe('accounts and privileges from a page of an object', () => {
  it('the kinds of change are the ones the connected role may ask for', async () => {
    const all = await t.get('/api/servers/1/accounts')
    expect(all.status).toBe(200)
    expect(all.json.changeKinds).toEqual(all.json.allChangeKinds)
    expect(all.json.changeKinds).toContain('create-role')
    // the roles are the grantees: no list of its own to ask for
    expect(all.json.grantees).toBeUndefined()
    const some = await plain.get('/api/servers/1/accounts')
    expect(some.status).toBe(200)
    expect(some.json.allChangeKinds).toEqual(all.json.allChangeKinds)
    expect(some.json.changeKinds).not.toContain('create-role')
    expect(some.json.changeKinds).not.toContain('drop-roles')
    expect(some.json.changeKinds).toContain('privilege')
    expect(some.json.changeKinds).toContain('alter-role')
  })

  it('privileges are read of an object of the tree, and a change is previewed in its database', async () => {
    await admin('CREATE TABLE app.bma_priv_t (id int PRIMARY KEY, v text)', undefined, db)
    const byRef = await t.post(`${dbPath}/privileges`, { ref: obj('table', 'bma_priv_t') })
    expect(byRef.status).toBe(200)
    expect(byRef.json.target).toEqual({ kind: 'table', schema: 'app', name: 'bma_priv_t' })
    expect(byRef.json.available).toContain('SELECT')
    const byTarget = await t.post(`${dbPath}/privileges`, { target: byRef.json.target })
    expect(byTarget.json.entries).toEqual(byRef.json.entries)
    expect(byTarget.json.owner).toBe(byRef.json.owner)
    for (const [ref, kind] of [
      [dbRef(), 'database'],
      [schemaRef(), 'schema'],
      [[...obj('table', 'bma_priv_t'), { kind: 'column', name: 'v' }], 'column'],
    ] as const) {
      const r = await t.post(`${dbPath}/privileges`, { ref })
      expect([kind, r.status, r.json.target?.kind]).toEqual([kind, 200, kind])
    }
    // neither or both is not a question
    expect((await t.post(`${dbPath}/privileges`, {})).status).toBe(400)
    const none = await t.post(`${dbPath}/privileges`, { ref: obj('index', 'bma_priv_t_pkey') })
    expect([none.status, errorOf(none).code]).toEqual([400, 'VALIDATION'])

    const preview = await t.post(`${dbPath}/accounts/changes/preview`, {
      change: {
        kind: 'privilege',
        action: 'grant',
        target: byRef.json.target,
        privileges: ['SELECT'],
        grantees: [null],
      },
    })
    expect(preview.status).toBe(200)
    expect(preview.json.statements[0].text).toMatch(/GRANT SELECT ON .*"bma_priv_t" TO PUBLIC/)
    const applied = await t.post(`${dbPath}/accounts/changes`, {
      change: {
        kind: 'privilege',
        action: 'grant',
        target: byRef.json.target,
        privileges: ['SELECT'],
        grantees: [null],
      },
    })
    expect(applied.status).toBe(200)
    const after = await t.post(`${dbPath}/privileges`, { ref: obj('table', 'bma_priv_t') })
    expect(JSON.stringify(after.json.entries)).toContain('"grantee":null')
  })

  it('default privileges come with the classes they are set for', async () => {
    const r = await t.get(`${dbPath}/accounts/default-privileges`)
    expect(r.status).toBe(200)
    expect(r.json.classes.map((c: Json) => c.key)).toEqual([
      'tables',
      'sequences',
      'functions',
      'types',
      'schemas',
    ])
    const tables = r.json.classes[0]
    expect(tables).toMatchObject({ targetKind: 'table', perNamespace: true })
    expect(tables.privileges).toContain('TRUNCATE')
    expect(r.json.classes[4]).toMatchObject({ privileges: ['USAGE', 'CREATE'], perNamespace: false })
  })
})

describe('a file of records with columns to leave out and records that are there', () => {
  const csv = (text: string) => new TextEncoder().encode(text)
  const rows = async () =>
    (await admin('SELECT id, v FROM app.bma_imp_t ORDER BY id', undefined, db)).map((r) => r.join('|'))

  it('skips what is already there, and reads a column without storing it', async () => {
    await admin(
      "CREATE TABLE app.bma_imp_t (id int PRIMARY KEY, v text, w text DEFAULT 'kept')",
      undefined,
      db,
    )
    await admin("INSERT INTO app.bma_imp_t (id, v) VALUES (1, 'old')", undefined, db)
    const at = `${app}/tables/bma_imp_t/import`
    // the default: a record that is there ends the import with nothing stored
    const clash = await t.req(
      'POST',
      `${at}${q({ format: 'csv', fields: ['id', 'v'] })}`,
      csv('id,v\n2,b\n1,new\n'),
    )
    expect([clash.status, errorOf(clash).sqlstate]).toEqual([400, '23505'])
    expect(await rows()).toEqual(['1|old'])

    const skipped = await t.req(
      'POST',
      `${at}${q({ format: 'csv', fields: ['id', 'v'], onConflict: 'skip' })}`,
      csv('id,v\n2,b\n1,new\n3,c\n'),
    )
    expect(skipped.status).toBe(200)
    expect(skipped.json).toEqual({ records: 2, skipped: 1 })
    expect(await rows()).toEqual(['1|old', '2|b', '3|c'])

    // the second column of the file is not stored
    const partial = await t.req(
      'POST',
      `${at}${q({ format: 'csv', fields: ['id', null, 'v'] })}`,
      csv('id,junk,v\n4,x,d\n'),
    )
    expect(partial.status).toBe(200)
    expect(partial.json).toEqual({ records: 1, skipped: 0 })
    expect(await rows()).toEqual(['1|old', '2|b', '3|c', '4|d'])
    // without a list of fields the file has the table's columns
    const whole = await t.req(
      'POST',
      `${at}${q({ format: 'csv', onConflict: 'skip' })}`,
      csv('id,v,w\n4,z,z\n5,e,f\n'),
    )
    expect(whole.json).toEqual({ records: 1, skipped: 1 })
    expect(await rows()).toEqual(['1|old', '2|b', '3|c', '4|d', '5|e'])
    // nothing of the staging is left
    const left = await admin("SELECT count(*) FROM pg_class WHERE relname LIKE 'bma_import_%'", undefined, db)
    expect(left[0]?.[0]).toBe('0')
    const none = await t.req('POST', `${at}${q({ format: 'csv', fields: [null] })}`, csv('a\n1\n'))
    expect(none.status).toBe(400)
  })
})

describe('the definition of a table whose key has storage parameters', () => {
  it('writes them with the constraint', async () => {
    await admin(
      'CREATE TABLE app.bma_fill_t (id int, u int, CONSTRAINT bma_fill_pk PRIMARY KEY (id) WITH (fillfactor = 70), CONSTRAINT bma_fill_u UNIQUE (u) WITH (fillfactor = 60) DEFERRABLE)',
      undefined,
      db,
    )
    const r = await t.get(`${app}/tables/bma_fill_t/definition`)
    expect(r.status).toBe(200)
    const text = JSON.stringify(r.json)
    expect(text).toContain("ADD CONSTRAINT bma_fill_pk PRIMARY KEY (id) WITH (fillfactor='70');")
    expect(text).toContain("ADD CONSTRAINT bma_fill_u UNIQUE (u) WITH (fillfactor='60') DEFERRABLE;")
  })
})

describe('the references of the containers a query result comes from', () => {
  it('answers each container in its place, and null for what cannot be described', async () => {
    await admin(
      'CREATE TABLE app.bma_ref_pairs (region text, no int, PRIMARY KEY (region, no))',
      undefined,
      db,
    )
    await admin(
      'CREATE TABLE public.bma_ref_notes (id int PRIMARY KEY, r text, n int, FOREIGN KEY (r, n) REFERENCES app.bma_ref_pairs (region, no))',
      undefined,
      db,
    )
    const r = await t.post('/api/servers/1/references', {
      containers: [
        obj('table', 'bma_ref_notes', 'public'),
        obj('table', 'bma_no_such_table'),
        obj('table', 'bma_ref_pairs'),
        obj('function', 'bma_ref_pairs'),
      ],
    })
    expect(r.status).toBe(200)
    const relations = r.json.relations as Json[]
    expect(relations).toHaveLength(4)
    expect(relations[0]).toHaveLength(1)
    expect((relations[0] as Json[])[0]).toMatchObject({
      fields: [['r'], ['n']],
      target: { path: obj('table', 'bma_ref_pairs') },
      targetFields: [['region'], ['no']],
    })
    expect(relations[1]).toBeNull()
    expect(relations[2]).toEqual([])
    expect(relations[3]).toBeNull()
    // a path that is not of this engine's shape is a bad request, as everywhere
    const bad = await t.post('/api/servers/1/references', { containers: [[{ kind: 'table', name: 'x' }]] })
    expect(bad.status).toBe(400)
  })
})
