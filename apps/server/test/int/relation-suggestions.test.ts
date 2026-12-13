import { readFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  RelationSuggestion,
  RelationSuggestionsResponse,
  RelationSuggestionsSaveResponse,
} from '@bettermyadmin/contracts'
import mysql from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fixtureSql } from '../../../../packages/graph-export/test/fixture.ts'
import {
  SAMPLE_VALUES,
  clearSuggestionMemory,
  runningRefreshes,
} from '../../src/database/relation-suggestions.ts'
import { backgroundJobs } from '../../src/db/background.ts'
import { MYSQL, testApp, testConfig } from '../support/app.ts'

/**
 * Suggested relations (BetterMyAdmin-only, X66): the relations of two databases whose foreign keys
 * were all dropped are found again from a workload of joins, the names and the values; the stored
 * result, its freshness, the background refresh, the rejection list, saving as internal relations,
 * the export of inferred relations, and what another account sees.
 */
// biome-ignore lint/suspicious/noExplicitAny: rows and response JSON read loosely in assertions
type Any = any
const RUN = process.env.VITEST_POOL_ID ?? '0'
const SHOP = `sr_shop_${RUN}`
const FIX = `sr_fix_${RUN}`
const BIG = `sr_big_${RUN}`
const USER = `sr_limited_${RUN}`
const clean = `DELETE FROM phpmyadmin.pma__relation WHERE master_db IN ('${SHOP}', '${FIX}', '${BIG}');`
let root: mysql.Connection
let mariadb = false
const dataDir = mkdtempSync(join(tmpdir(), 'bma-sr-'))
const storage = { controluser: 'pma', controlpass: 'pmapass', pmadb: 'phpmyadmin' }
// never refreshed automatically unless a test says so
const app = testApp(testConfig({ SuggestRelationsInterval: 0, DataDir: dataDir }, storage))
const limited = testApp(testConfig({ SuggestRelationsInterval: 0 }))
const auto = testApp(
  testConfig({ SuggestRelationsInterval: 3600, KnowledgeGraphAutoRelations: true }, storage),
)

type Fk = { table: string; columns: string[]; refTable: string; refColumns: string[] }
const key = (r: Fk) => `${r.table}(${r.columns.join(',')})>${r.refTable}(${r.refColumns.join(',')})`

/** The foreign keys of a database, then every one of them dropped. */
async function dropForeignKeys(db: string): Promise<Fk[]> {
  const [rows] = (await root.query(
    'SELECT TABLE_NAME t, CONSTRAINT_NAME n, COLUMN_NAME c, REFERENCED_TABLE_NAME rt, REFERENCED_COLUMN_NAME rc FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION',
    [db],
  )) as Any
  const fks = new Map<string, Fk>()
  for (const r of rows) {
    const k = `${r.t}\u0000${r.n}`
    const fk: Fk = fks.get(k) ?? { table: r.t, columns: [], refTable: r.rt, refColumns: [] }
    fk.columns.push(r.c)
    fk.refColumns.push(r.rc)
    fks.set(k, fk)
  }
  for (const k of fks.keys()) {
    const [t, n] = k.split('\u0000')
    await root.query(`ALTER TABLE \`${db}\`.\`${t}\` DROP FOREIGN KEY \`${n}\``)
  }
  return [...fks.values()]
}

/** Runs statements with `db` as the default database, so their digests carry it. */
async function workload(db: string, statements: Array<[string, number]>) {
  const conn = await mysql.createConnection({ ...MYSQL, database: db })
  for (const [sql, times] of statements) for (let i = 0; i < times; i++) await conn.query(sql)
  await conn.end()
}

const state = (t: typeof app, db: string, table?: string) =>
  t.req(
    'GET',
    `/api/servers/1/databases/${db}/relation-suggestions${table ? `?table=${encodeURIComponent(table)}` : ''}`,
  )
const refresh = async (t: typeof app, db: string) => {
  const r = await t.req('POST', `/api/servers/1/databases/${db}/relation-suggestions/refresh`, {})
  expect(r.status).toBe(200)
  return r.json as unknown as RelationSuggestionsResponse
}
const find = (list: RelationSuggestion[], fk: Fk) => list.find((s) => key(s) === key(fk))

/** precision and recall of the selected (pre-ticked) suggestions against the dropped foreign keys */
function accuracy(list: RelationSuggestion[], truth: Fk[]) {
  const real = new Set(truth.map(key))
  const selected = list.filter((s) => s.selected)
  const hit = selected.filter((s) => real.has(key(s))).length
  return {
    found: truth.filter((fk) => find(list, fk) !== undefined).length,
    selected: selected.length,
    truePositives: hit,
    precision: selected.length === 0 ? 1 : hit / selected.length,
    recall: truth.length === 0 ? 1 : hit / truth.length,
    falseHigh: list.filter((s) => s.confidence === 'high' && !real.has(key(s))).map(key),
  }
}

let shopFks: Fk[] = []
let fixFks: Fk[] = []

beforeAll(async () => {
  root = await mysql.createConnection({ ...MYSQL, multipleStatements: true, charset: 'utf8mb4' })
  const [v] = (await root.query('SELECT VERSION() AS v')) as Any
  mariadb = String(v[0].v).toLowerCase().includes('mariadb')
  clearSuggestionMemory()
  // the joins of the workload are read from the statement digests; on a server that has run many
  // tests the digest table is full (performance_schema_digests_size) and new statements go
  // unrecorded, so it is emptied first (no performance_schema on MariaDB: nothing to empty)
  if (!mariadb) await root.query('TRUNCATE TABLE performance_schema.events_statements_summary_by_digest')
  // the demo shop, as docker/demo/acme_store.sql creates it, under another name
  let shop = readFileSync(new URL('../../../../docker/demo/acme_store.sql', import.meta.url), 'utf8')
  shop = shop.replaceAll('acme_store', SHOP)
  if (mariadb) shop = shop.replaceAll('utf8mb4_0900_ai_ci', 'utf8mb4_unicode_ci')
  await root.query(`${clean} DROP DATABASE IF EXISTS ${FIX}; DROP DATABASE IF EXISTS ${BIG};`)
  await root.query(shop)
  await root.query(`CREATE DATABASE ${FIX} DEFAULT CHARACTER SET utf8mb4`)
  await root.query(fixtureSql(FIX))
  shopFks = await dropForeignKeys(SHOP)
  fixFks = await dropForeignKeys(FIX)
  expect(shopFks.length).toBe(5)
  expect(fixFks.length).toBe(8)
  // what an application of the shop would run: not every relation is joined on
  await workload(SHOP, [
    [
      "SELECT o.id, c.email FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.status = 'paid'",
      12,
    ],
    [
      'SELECT c.first_name, COUNT(*) FROM customers c LEFT JOIN orders o ON o.customer_id = c.id GROUP BY c.id',
      3,
    ],
    [
      'SELECT p.name, i.quantity FROM order_items i JOIN products p ON p.id = i.product_id JOIN orders o ON o.id = i.order_id WHERE o.id = 7',
      9,
    ],
    ['SELECT r.rating, p.sku FROM reviews r, products p WHERE r.product_id = p.id AND r.rating >= 4', 4],
    // a join that is no relation: ratings compared with stock
    ['SELECT COUNT(*) FROM reviews r JOIN products p ON r.rating = p.stock', 2],
  ])
  await workload(FIX, [
    ['SELECT l.qty FROM order_line l JOIN product p ON l.sku = p.sku AND l.rev = p.rev', 5],
    ['SELECT * FROM product_tag pt JOIN product p USING (sku, rev) JOIN tag t ON t.id = pt.tag_id', 5],
    ['SELECT c.email FROM coupon k JOIN customer c ON k.customer_email = c.email', 2],
    ['SELECT o.id FROM `order` o JOIN `order` parent ON o.parent_id = parent.id', 2],
  ])
  await root.query(`DROP USER IF EXISTS '${USER}'@'%'; CREATE USER '${USER}'@'%' IDENTIFIED BY '${USER}';
    GRANT SELECT ON ${SHOP}.orders TO '${USER}'@'%';
    GRANT SELECT ON ${SHOP}.customers TO '${USER}'@'%';`)
  await app.login()
  await auto.login()
  expect((await limited.login(USER, USER)).status).toBe(200)
}, 120_000)

afterAll(async () => {
  await root.query(
    `${clean} DROP DATABASE IF EXISTS ${SHOP}; DROP DATABASE IF EXISTS ${FIX}; DROP DATABASE IF EXISTS ${BIG}; DROP USER IF EXISTS '${USER}'@'%'`,
  )
  await root.end()
  await app.close()
  await limited.close()
  await auto.close()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('accuracy: the dropped foreign keys are found again', () => {
  it('the demo shop', async () => {
    const before = (await state(app, SHOP)).json as unknown as RelationSuggestionsResponse
    expect(before).toMatchObject({ computedAt: null, stale: true, refreshing: false, suggestions: [] })
    const r = await refresh(app, SHOP)
    expect(r.computedAt).toBeGreaterThan(0)
    expect(r.stale).toBe(false)
    const a = accuracy(r.suggestions, shopFks)
    console.log(`suggested relations, ${SHOP} (${mariadb ? 'MariaDB' : 'MySQL'}):`, JSON.stringify(a))
    // every dropped foreign key is suggested and pre-ticked, and nothing else is
    expect(a).toMatchObject({
      found: 5,
      truePositives: 5,
      selected: 5,
      precision: 1,
      recall: 1,
      falseHigh: [],
    })
    const orders = find(r.suggestions, shopFks.find((f) => f.table === 'orders') as Fk) as RelationSuggestion
    if (mariadb) {
      // MariaDB runs without performance_schema by default: names and values only
      expect(r.notices).toContain('performance-schema-off')
      expect(orders).toMatchObject({ confidence: 'medium', join: null, name: 'table_key' })
    } else {
      expect(r.notices).toEqual([])
      expect(r.statements).toBeGreaterThanOrEqual(4)
      expect(orders).toMatchObject({
        confidence: 'high',
        selected: true,
        join: { shapes: 2 },
        name: 'table_key',
        typeNotes: [],
        fkBlocked: null,
      })
      // 12 + 3 runs of the two statements (the digests of an earlier run of this test add to it)
      expect(orders.join?.executions).toBeGreaterThanOrEqual(15)
      expect(orders.data).toMatchObject({ limited: false })
      expect(orders.data?.matched).toBe(orders.data?.sampled)
      // joined on in the workload, but the values do not match: never selected
      const junk = r.suggestions.find((s) => s.table === 'reviews' && s.columns[0] === 'rating')
      expect(junk).toBeUndefined()
    }
  })

  it('the typed fixture: composite keys, a self-reference, a unique key as target, a name with a space', async () => {
    const r = await refresh(app, FIX)
    const a = accuracy(r.suggestions, fixFks)
    console.log(`suggested relations, ${FIX} (${mariadb ? 'MariaDB' : 'MySQL'}):`, JSON.stringify(a))
    expect(a.falseHigh).toEqual([])
    expect(a.precision).toBe(1)
    if (mariadb) {
      // without statements the two composite keys cannot be found: names match single columns only
      expect(a.found).toBe(6)
    } else {
      expect(a).toMatchObject({ found: 8, recall: 1 })
      const composite = find(
        r.suggestions,
        fixFks.find((f) => f.table === 'order_line' && f.columns.length === 2) as Fk,
      )
      expect(composite).toMatchObject({ confidence: 'high', join: { shapes: 1 }, name: null })
    }
  })
})

describe('the stored result', () => {
  it('is read back at once, per table, and goes stale when the schema changes', async () => {
    const all = (await state(app, SHOP)).json as unknown as RelationSuggestionsResponse
    expect(all).toMatchObject({ stale: false, refreshing: false, storage: true, autoApply: false })
    expect(all.suggestions).toHaveLength(5)
    const one = (await state(app, SHOP, 'reviews')).json as unknown as RelationSuggestionsResponse
    expect(one.suggestions.map((s) => s.table)).toEqual(['reviews', 'reviews'])

    // a real foreign key appears: the suggestion is gone at once, the rest is marked stale
    await root.query(
      `ALTER TABLE ${SHOP}.reviews ADD CONSTRAINT fk_tmp FOREIGN KEY (product_id) REFERENCES ${SHOP}.products (id)`,
    )
    const after = (await state(app, SHOP)).json as unknown as RelationSuggestionsResponse
    expect(after.stale).toBe(true)
    expect(after.suggestions).toHaveLength(4)
    expect(after.suggestions.some((s) => s.table === 'reviews' && s.columns[0] === 'product_id')).toBe(false)
    await root.query(`ALTER TABLE ${SHOP}.reviews DROP FOREIGN KEY fk_tmp`)
    if (!mariadb) await root.query(`ALTER TABLE ${SHOP}.reviews DROP INDEX fk_tmp`)
    else await root.query(`ALTER TABLE ${SHOP}.reviews DROP INDEX IF EXISTS fk_tmp`)
    expect(
      ((await state(app, SHOP)).json as unknown as RelationSuggestionsResponse).suggestions,
    ).toHaveLength(5)
  })

  it('a rejected suggestion stays away, also after a refresh, until the rejection is taken back', async () => {
    const all = (await state(app, SHOP)).json as unknown as RelationSuggestionsResponse
    const victim = all.suggestions.find(
      (s) => s.table === 'reviews' && s.columns[0] === 'customer_id',
    ) as RelationSuggestion
    const path = `/api/servers/1/databases/${SHOP}/relation-suggestions/reject`
    const r = await app.req('POST', path, { ids: [victim.id] })
    expect((r.json as unknown as RelationSuggestionsResponse).suggestions).toHaveLength(4)
    expect((await refresh(app, SHOP)).suggestions).toHaveLength(4)
    const back = await app.req('POST', path, { ids: [victim.id], rejected: false })
    expect((back.json as unknown as RelationSuggestionsResponse).suggestions).toHaveLength(5)
  })

  it('another account has its own result, of what it can see', async () => {
    const none = (await state(limited, SHOP)).json as unknown as RelationSuggestionsResponse
    expect(none).toMatchObject({ computedAt: null, suggestions: [], storage: false })
    const r = await refresh(limited, SHOP)
    expect(r.suggestions.map(key)).toEqual(['orders(customer_id)>customers(id)'])
    // no access to performance_schema: the names and the values still find it
    if (!mariadb) expect(r.notices).toEqual(['performance-schema-denied'])
    expect(r.suggestions[0]).toMatchObject({ confidence: 'medium', join: null, selected: true })
    // root's result is untouched
    expect(
      ((await state(app, SHOP)).json as unknown as RelationSuggestionsResponse).suggestions,
    ).toHaveLength(5)
  })
})

describe('using the suggestions', () => {
  it('an export writes the chosen ones, marked as inferred, and does not turn into evidence for them', async () => {
    const all = (await state(app, SHOP)).json as unknown as RelationSuggestionsResponse
    const pick = all.suggestions.find(
      (s) => s.table === 'reviews' && s.columns[0] === 'customer_id',
    ) as RelationSuggestion
    const base = `/api/servers/1/databases/${SHOP}/knowledge-graph`
    const inferred = [
      { table: pick.table, columns: pick.columns, refTable: pick.refTable, refColumns: pick.refColumns },
    ]
    const owl = await app.req('POST', `${base}/preview`, { format: 'owl', content: 'data', inferred })
    expect(owl.status).toBe(200)
    expect(String(owl.json.text)).toContain(
      'Inferred relation: not declared as a foreign key in the database.',
    )
    expect(String(owl.json.text)).toContain('reviews#ref-customer_id>')
    // a property graph declares the edge property up front
    const graphml = await app.req('POST', `${base}/preview`, { format: 'graphml', content: 'data', inferred })
    expect(String(graphml.json.text)).toMatch(
      /<key [^>]*for="edge"[^>]*attr\.name="inferred"[^>]*attr\.type="boolean"/,
    )
    const dot = await app.req('POST', `${base}/preview`, { format: 'dot', inferred })
    expect(String(dot.json.text)).toContain('style=dotted')
    // without `inferred` the relation is not there
    const plain = await app.req('POST', `${base}/preview`, { format: 'dot' })
    expect(String(plain.json.text)).not.toContain('reviews" -> "customers"')
    // unknown columns are left out, not an error
    const bad = await app.req('POST', `${base}/preview`, {
      format: 'dot',
      inferred: [{ table: 'reviews', columns: ['nope'], refTable: 'customers', refColumns: ['id'] }],
    })
    expect(bad.status).toBe(200)
    // the export's own join of the inferred relation is not counted as a statement that joins on it
    const again = await refresh(app, SHOP)
    const same = again.suggestions.find((s) => s.id === pick.id) as RelationSuggestion
    expect(same.join).toEqual(pick.join)
  })

  it('saving writes internal relations (one column each); a saved one is a relation, no suggestion', async () => {
    const all = (await state(app, FIX)).json as unknown as RelationSuggestionsResponse
    const single = all.suggestions.find(
      (s) => s.table === 'order' && s.columns[0] === 'customer_id',
    ) as RelationSuggestion
    const composite = all.suggestions.find((s) => s.columns.length === 2)
    const relations = [single, ...(composite === undefined ? [] : [composite])].map((s) => ({
      table: s.table,
      columns: s.columns,
      refTable: s.refTable,
      refColumns: s.refColumns,
    }))
    const r = await app.req('POST', `/api/servers/1/databases/${FIX}/relation-suggestions/save`, {
      relations,
    })
    expect(r.status).toBe(200)
    const saved = r.json as unknown as RelationSuggestionsSaveResponse
    expect(saved.saved).toBe(1)
    expect(saved.notSaved).toHaveLength(composite === undefined ? 0 : 1)
    expect(saved.suggestions.some((s) => s.id === single.id)).toBe(false)
    const [rows] = (await root.query(
      'SELECT master_table, master_field, foreign_db, foreign_table, foreign_field FROM phpmyadmin.pma__relation WHERE master_db = ?',
      [FIX],
    )) as Any
    expect(rows).toEqual([
      {
        master_table: 'order',
        master_field: 'customer_id',
        foreign_db: FIX,
        foreign_table: 'customer',
        foreign_field: 'id',
      },
    ])
    // the knowledge graph and the ER diagram read it as an internal relation
    const page = await app.req('GET', `/api/servers/1/databases/${FIX}/knowledge-graph`)
    expect(page.json.relations).toBe(1)
    const diagram = await app.req('GET', `/api/servers/1/databases/${FIX}/er-diagram`)
    expect(JSON.stringify(diagram.json)).toContain('"customer_id"')
    expect(JSON.stringify(diagram.json)).toMatch(/internal/)
    // saving again changes nothing
    const twice = await app.req('POST', `/api/servers/1/databases/${FIX}/relation-suggestions/save`, {
      relations,
    })
    expect((twice.json as unknown as RelationSuggestionsSaveResponse).saved).toBe(0)
    // without configuration storage nothing can be saved
    const no = await limited.req('POST', `/api/servers/1/databases/${SHOP}/relation-suggestions/save`, {
      relations: [{ table: 'orders', columns: ['customer_id'], refTable: 'customers', refColumns: ['id'] }],
    })
    expect(no.json).toMatchObject({ saved: 0, storage: false })
    expect((no.json as unknown as RelationSuggestionsSaveResponse).notSaved).toHaveLength(1)
  })

  it('KnowledgeGraphAutoRelations writes the high-confidence ones without being asked', async () => {
    const r = await refresh(auto, SHOP)
    expect(r.autoApply).toBe(true)
    const dot = await auto.req('POST', `/api/servers/1/databases/${SHOP}/knowledge-graph/preview`, {
      format: 'dot',
    })
    const text = String(dot.json.text)
    const high = r.suggestions.filter((s) => s.confidence === 'high' && s.selected)
    const medium = r.suggestions.filter((s) => s.confidence !== 'high')
    for (const s of high)
      expect(text).toContain(`"${s.table}" -> "${s.refTable}" [label="${s.columns[0]}", style=dotted]`)
    for (const s of medium)
      expect(text).not.toContain(`"${s.table}" -> "${s.refTable}" [label="${s.columns[0]}"`)
    if (!mariadb) expect(high.length).toBeGreaterThan(0)
  })
})

describe('the background refresh', () => {
  it('opening a database starts one refresh; requests do not wait for it; a logout stops it', async () => {
    await root.query(`DROP DATABASE IF EXISTS ${BIG}; CREATE DATABASE ${BIG}`)
    await root.query(`CREATE TABLE ${BIG}.owners (id INT NOT NULL PRIMARY KEY)`)
    await root.query(
      `CREATE TABLE ${BIG}.things (id INT NOT NULL PRIMARY KEY, owner_id INT NOT NULL, KEY (owner_id))`,
    )
    // more distinct values than a check looks at
    const n = SAMPLE_VALUES + 3000
    for (let i = 0; i < n; i += 1000)
      await root.query(
        `INSERT INTO ${BIG}.owners (id) VALUES ${Array.from({ length: 1000 }, (_, j) => `(${i + j + 1})`).join(',')}`,
      )
    await root.query(`INSERT INTO ${BIG}.things (id, owner_id) SELECT id, id FROM ${BIG}.owners`)

    expect(runningRefreshes()).toBe(0)
    const t0 = Date.now()
    const [a, b, c] = await Promise.all([
      auto.req('GET', `/api/servers/1/databases/${BIG}/relation-suggestions/touch`),
      state(auto, BIG),
      state(auto, BIG),
    ])
    expect(a.status).toBe(200)
    expect(Date.now() - t0).toBeLessThan(5000)
    // three requests opened the database: one refresh
    expect(runningRefreshes()).toBeLessThanOrEqual(1)
    const first = b.json as unknown as RelationSuggestionsResponse
    expect(first.computedAt).toBeNull()
    expect(c.status).toBe(200)
    let got = first
    for (let i = 0; i < 100 && got.computedAt === null; i++) {
      await new Promise((r) => setTimeout(r, 100))
      got = (await state(auto, BIG)).json as unknown as RelationSuggestionsResponse
    }
    expect(got.computedAt).not.toBeNull()
    expect(got.refreshing).toBe(false)
    expect(runningRefreshes()).toBe(0)
    expect(backgroundJobs()).toBe(0)
    expect(got.suggestions.map(key)).toEqual(['things(owner_id)>owners(id)'])
    // the check looked at the first values only and says so; a foreign key is not offered on a sample
    expect(got.suggestions[0]).toMatchObject({
      confidence: 'medium',
      data: { sampled: SAMPLE_VALUES, matched: SAMPLE_VALUES, limited: true },
      fkBlocked: 'unchecked',
    })
    // fresh now: opening the database again starts nothing
    const idle = await auto.req('GET', `/api/servers/1/databases/${BIG}/relation-suggestions/touch`)
    expect(idle.json).toEqual({ started: false })
    expect(runningRefreshes()).toBe(0)

    // a refresh in flight ends with the session
    const other = testApp(testConfig({ SuggestRelationsInterval: 3600 }))
    await other.login()
    clearSuggestionMemory()
    const started = await other.req('GET', `/api/servers/1/databases/${BIG}/relation-suggestions/touch`)
    expect(started.json).toEqual({ started: true })
    await other.req('POST', '/api/auth/logout', {})
    for (let i = 0; i < 50 && runningRefreshes() > 0; i++) await new Promise((r) => setTimeout(r, 100))
    expect(runningRefreshes()).toBe(0)
    expect(backgroundJobs()).toBe(0)
    await other.close()
  }, 60_000)

  it('with SuggestRelationsInterval 0 nothing starts by itself', async () => {
    const t = await app.req('GET', `/api/servers/1/databases/${BIG}/relation-suggestions/touch`)
    expect(t.json).toEqual({ started: false })
    const s = (await state(app, BIG)).json as unknown as RelationSuggestionsResponse
    expect(s).toMatchObject({ computedAt: null, refreshing: false, stale: true })
    expect(runningRefreshes()).toBe(0)
  })
})
