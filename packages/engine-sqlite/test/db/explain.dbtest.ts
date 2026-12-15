import type { ExplainPort, PlanNode, PlanTree, Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SQLITE_SQL, createSqliteEngine, sqlitePlanText, sqlitePlanTree } from '../../src/server/index.ts'
import { inDatabase, request, run, script, serverOf, workspace } from './support.ts'

/**
 * Query plans on SQLite (`engine.feature('explain')`): EXPLAIN QUERY PLAN as a tree of the steps
 * SQLite names, of the statements that have a plan, with nothing run and nothing made up.
 */
const ws = workspace('explain')
const DB = 'plans.db'
const FIXED = 'fixed.db'
const SERVER = serverOf(ws.root)
/** The same directory for a person who may read its files and not change them. */
const READER = {
  index: 1,
  engine: 'sqlite',
  sqlite_directories: [{ path: ws.root, read_only: false, allow: { write: 'someone-else' } }],
}
const engine = createSqliteEngine()
const port = engine.feature('explain') as ExplainPort

let s: Session
const q = (text: string, params?: string[]) => ({
  language: SQLITE_SQL,
  text,
  ...(params !== undefined ? { params } : {}),
})
const plan = async (session: Session, text: string, params?: string[]): Promise<PlanTree> => {
  const r = await port.explain(session, q(text, params), { analyze: false })
  if (r.format !== 'tree') throw new Error(`not a tree: ${r.format}`)
  return r.plan
}
const kindOf = async (fn: () => unknown): Promise<string | null> => {
  try {
    await fn()
    return null
  } catch (e) {
    return engine.connector.normaliseError(e)?.kind ?? `not neutral: ${String(e)}`
  }
}
const value = async (text: string) => (await run(s, text)).rows[0]?.[0]
const flat = (n: PlanNode): PlanNode[] => [n, ...n.children.flatMap(flat)]

beforeAll(async () => {
  const tables = [
    'CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT UNIQUE)',
    'CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers (id), total NUMERIC)',
    'CREATE INDEX orders_by_customer ON orders (customer_id)',
    "INSERT INTO customers VALUES (1, 'a@example.com')",
    'INSERT INTO orders VALUES (1, 1, 10), (2, 1, 20)',
  ]
  script(ws.path(DB), ...tables)
  script(ws.path(FIXED), ...tables)
  s = await engine.connector.open(request(SERVER, inDatabase(DB)))
})

afterAll(async () => {
  s?.release()
  await engine.connector.closeAll()
  ws.cleanup()
})

describe('the plan of a statement', () => {
  it('is a capability of every connection, and never a measured one', async () => {
    const caps = await engine.capabilities(s)
    expect(caps.has('query.explain')).toBe(true)
    expect(caps.has('query.explain.visual')).toBe(true)
    expect(caps.has('query.explain.analyze')).toBe(false)
    expect(port.options?.(s)).toEqual([])
  })

  it('is the steps of EXPLAIN QUERY PLAN, each under the step it belongs to', async () => {
    const p = await plan(
      s,
      // CROSS JOIN: SQLite keeps the order the tables are written in
      'SELECT * FROM orders o CROSS JOIN customers c ON c.id = o.customer_id WHERE o.customer_id = 1 ORDER BY o.total',
    )
    expect(p.statement).toMatch(/^EXPLAIN QUERY PLAN SELECT \* FROM orders o/)
    expect(p.root.type).toBe('QUERY PLAN')
    expect(p.root.children.map((n) => n.type)).toEqual([
      'SEARCH o USING INDEX orders_by_customer (customer_id=?)',
      'SEARCH c USING INTEGER PRIMARY KEY (rowid=?)',
      'USE TEMP B-TREE FOR ORDER BY',
    ])
    // what the sqlite3 shell prints
    expect(p.raw).toBe(
      [
        'QUERY PLAN',
        '|--SEARCH o USING INDEX orders_by_customer (customer_id=?)',
        '|--SEARCH c USING INTEGER PRIMARY KEY (rowid=?)',
        '`--USE TEMP B-TREE FOR ORDER BY',
      ].join('\n'),
    )
    expect(JSON.parse(JSON.stringify(p))).toEqual(p)
  })

  it('nests the steps of a subquery and of a compound statement', async () => {
    const p = await plan(
      s,
      'SELECT id FROM orders WHERE customer_id IN (SELECT id FROM customers) UNION SELECT id FROM customers ORDER BY 1',
    )
    const all = flat(p.root)
    expect(all.length).toBeGreaterThan(4)
    expect(Math.max(...all.map((n) => depth(p.root, n)))).toBeGreaterThan(1)
    expect(p.raw).toContain('|  ')
  })

  it('says no cost, no estimate and no time: SQLite gives none', async () => {
    const p = await plan(s, 'SELECT * FROM orders')
    expect(p.planningMs).toBeNull()
    expect(p.executionMs).toBeNull()
    for (const n of flat(p.root)) {
      expect(n).toMatchObject({ cost: null, rows: null, actual: null, exclusiveMs: null })
      expect(n).toMatchObject({ relation: null, alias: null, index: null, conditions: {} })
    }
  })

  it('takes a statement with placeholders, with or without their values', async () => {
    const text = 'SELECT * FROM orders WHERE customer_id = ?1'
    expect((await plan(s, text)).root.children[0]?.type).toMatch(/orders_by_customer/)
    expect((await plan(s, text, ['1'])).root.children[0]?.type).toMatch(/orders_by_customer/)
  })

  it.each([
    ['an insert', "INSERT INTO customers SELECT id + 10, 'x' || id FROM customers"],
    ['a replace', "REPLACE INTO customers VALUES (1, 'gone')"],
    ['an update', 'UPDATE orders SET total = 0 WHERE customer_id = 1'],
    ['a delete', 'DELETE FROM orders WHERE customer_id = 1'],
    [
      'a delete after WITH',
      'WITH c AS (SELECT 1 AS id) DELETE FROM orders WHERE customer_id IN (SELECT id FROM c)',
    ],
  ])('plans %s and runs nothing', async (_what, text) => {
    const p = await plan(s, text)
    expect(p.root.children.length).toBeGreaterThan(0)
    expect(await value('SELECT count(*) FROM orders')).toBe('2')
    expect(await value('SELECT group_concat(email) FROM customers')).toBe('a@example.com')
    expect(await value('SELECT sum(total) FROM orders')).toBe('30')
    expect(s.transaction).toBe('idle')
  })

  it('plans on a file the person may only read, of a statement that would change it', async () => {
    const reader = await engine.connector.open(request(READER, inDatabase(FIXED), 'reader'))
    try {
      expect((await run(reader, 'DELETE FROM orders')).error?.kind).toBe('permission')
      const caps = await engine.capabilities(reader)
      expect(caps.has('edit.rows')).toBe(false)
      expect(caps.has('query.explain')).toBe(true)
      const p = await plan(reader, 'DELETE FROM orders WHERE customer_id = 1')
      expect(p.root.children[0]?.type).toMatch(/orders_by_customer/)
      expect((await run(reader, 'SELECT count(*) FROM orders')).rows).toEqual([['2']])
    } finally {
      reader.release()
    }
  })

  it('the statement it would send, without sending it', () => {
    expect(port.statement?.(s, q('  SELECT 1 ;'), { analyze: false })).toEqual({
      language: SQLITE_SQL,
      text: 'EXPLAIN QUERY PLAN SELECT 1',
    })
  })
})

describe('what has no plan is refused', () => {
  it('a measured plan: SQLite has none, and the plan alone is not given for it', async () => {
    expect(await kindOf(() => port.explain(s, q('SELECT 1'), { analyze: true }))).toBe('other')
    expect(await kindOf(() => port.statement?.(s, q('SELECT 1'), { analyze: true }))).toBe('other')
  })

  it.each([
    ['a PRAGMA that sets a value', 'PRAGMA foreign_keys = OFF'],
    ['a PRAGMA that reads', 'PRAGMA table_info(orders)'],
    ['a definition', 'CREATE TABLE made (a)'],
    ['a drop', 'DROP TABLE orders'],
    ['an explained statement', 'EXPLAIN SELECT 1'],
    ['a planned statement', 'EXPLAIN QUERY PLAN SELECT 1'],
    ['a transaction', 'BEGIN'],
    ['ATTACH', `ATTACH '${FIXED}' AS other`],
    ['VACUUM', 'VACUUM'],
    ['two statements', 'SELECT 1; DELETE FROM orders'],
    ['a statement after a PRAGMA', 'PRAGMA foreign_keys = OFF; SELECT 1'],
    ['nothing', '  -- only a comment'],
  ])('%s', async (_what, text) => {
    const before = await value('PRAGMA foreign_keys')
    expect(await kindOf(() => port.explain(s, q(text), { analyze: false })), text).toBe('invalid-value')
    expect(await kindOf(() => port.statement?.(s, q(text), { analyze: false })), text).toBe('invalid-value')
    expect(await value('PRAGMA foreign_keys')).toBe(before)
    expect(await value('SELECT count(*) FROM orders')).toBe('2')
    expect(await value("SELECT count(*) FROM sqlite_schema WHERE name = 'made'")).toBe('0')
    expect((await run(s, 'PRAGMA database_list')).rows.map((r) => r[1])).toEqual(['main'])
    expect(s.transaction).toBe('idle')
  })

  it('a statement SQLite cannot compile is its own error', async () => {
    expect(await kindOf(() => plan(s, 'SELECT * FROM WHERE'))).toBe('syntax')
    // text that starts no statement at all is the parser's to refuse
    for (const text of [
      'SELEC 1',
      '42',
      'WITH c AS (SELECT 1)',
      'WITH c AS (SELECT 1) PRAGMA foreign_keys = OFF',
    ])
      expect(await kindOf(() => plan(s, text)), text).toBe('syntax')
    expect(await value('PRAGMA foreign_keys')).toBe('1')
    expect(await kindOf(() => plan(s, 'SELECT * FROM nowhere'))).toBe('not-found')
  })

  it('options and another language', async () => {
    expect(
      await kindOf(() => port.explain(s, q('SELECT 1'), { analyze: false, options: { verbose: 'true' } })),
    ).toBe('invalid-value')
    expect(
      await kindOf(() => port.explain(s, { language: 'sql:mysql', text: 'SELECT 1' }, { analyze: false })),
    ).toBe('other')
  })
})

describe('the rows of EXPLAIN QUERY PLAN as a tree', () => {
  it('puts a step under its parent, and under the statement when it has none', () => {
    const root = sqlitePlanTree([
      [2n, 0n, 0n, 'MERGE (UNION)'],
      [4n, 2n, 0n, 'LEFT'],
      [8n, 4n, 56n, 'SCAN t'],
      [51n, 2n, 0n, 'RIGHT'],
      [53n, 51n, 0n, 'SCAN CONSTANT ROW'],
      // a parent that was never listed: the statement itself
      [60n, 99n, 0n, 'ORPHAN'],
    ])
    expect(sqlitePlanText(root)).toBe(
      [
        'QUERY PLAN',
        '|--MERGE (UNION)',
        '|  |--LEFT',
        '|  |  `--SCAN t',
        '|  `--RIGHT',
        '|     `--SCAN CONSTANT ROW',
        '`--ORPHAN',
      ].join('\n'),
    )
    expect(sqlitePlanText(sqlitePlanTree([]))).toBe('QUERY PLAN')
  })
})

function depth(root: PlanNode, node: PlanNode, at = 0): number {
  if (root === node) return at
  for (const child of root.children) {
    const found = depth(child, node, at + 1)
    if (found >= 0) return found
  }
  return -1
}
