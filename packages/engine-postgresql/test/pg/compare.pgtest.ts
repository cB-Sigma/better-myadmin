import { ref } from '@bettermyadmin/engine-api'
import type { ComparePort, CompareResult, Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import { admin, dbScope, dropDatabase, freshDatabase, named, request } from './support.ts'

/**
 * Two namespaces compared: the statements the comparison gives are run on the target, and a second
 * comparison finds nothing left.
 */
const A = named(`cmp_a_${process.pid}`)
const B = named(`cmp_b_${process.pid}`)
const engine = createPostgresqlEngine()
const port = engine.feature('compare') as ComparePort

const SOURCE = [
  'CREATE SCHEMA shop',
  "CREATE TYPE shop.state AS ENUM ('new', 'paid', 'sent')",
  'CREATE TABLE shop.customers (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, email text UNIQUE)',
  `CREATE TABLE shop.orders (id bigserial PRIMARY KEY, customer_id integer NOT NULL REFERENCES shop.customers,
     state shop.state NOT NULL DEFAULT 'new', total numeric(12,2) NOT NULL CHECK (total >= 0), note text)`,
  'CREATE INDEX orders_customer ON shop.orders (customer_id)',
  "CREATE VIEW shop.paid AS SELECT o.id, o.total FROM shop.orders o WHERE o.state = 'paid'",
  "COMMENT ON TABLE shop.orders IS 'what was bought'",
  'CREATE FUNCTION shop.total_of(c integer) RETURNS numeric LANGUAGE sql STABLE AS $$ SELECT coalesce(sum(total), 0) FROM shop.orders WHERE customer_id = c $$',
]
const TARGET = [
  'CREATE SCHEMA shop',
  "CREATE TYPE shop.state AS ENUM ('new', 'paid')",
  'CREATE TABLE shop.customers (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text)',
  'CREATE TABLE shop.orders (id bigserial PRIMARY KEY, customer_id integer NOT NULL, total numeric(10,2), legacy text)',
  'CREATE TABLE shop.leftover (n integer)',
  "INSERT INTO shop.customers (name) VALUES ('Ada')",
  'INSERT INTO shop.orders (customer_id, total) VALUES (1, 12.50)',
]

let a: Session
let b: Session
const side = (session: Session, db: string, schema?: string) => ({
  session,
  scope: schema === undefined ? ref(1, ['database', db]) : ref(1, ['database', db], ['schema', schema]),
})
async function run(db: string, result: CompareResult): Promise<void> {
  for (const st of result.statements) await admin(db, st.query.text)
}

beforeAll(async () => {
  await freshDatabase(A)
  await freshDatabase(B)
  for (const st of SOURCE) await admin(A, st)
  for (const st of TARGET) await admin(B, st)
  a = await engine.connector.open(request(dbScope(A)))
  b = await engine.connector.open(request(dbScope(B)))
})
afterAll(async () => {
  a?.release()
  b?.release()
  await engine.connector.closeAll()
  await dropDatabase(A)
  await dropDatabase(B)
})

describe('comparing two databases', () => {
  it('describes its options as form fields', () => {
    expect(port.compareOptions(a).map((o) => o.name)).toEqual([
      'drop',
      'owner',
      'comments',
      'lowLock',
      'concurrently',
    ])
  })

  it('lists what differs, with what each statement costs, and changes nothing', async () => {
    const r = await port.compare(side(a, A), side(b, B))
    expect(r.refused).toEqual([])
    const changes = Object.fromEntries(r.differences.map((d) => [d.object, d.change]))
    expect(changes['table shop.leftover']).toBe('drop')
    expect(changes['table shop.orders']).toBe('alter')
    expect(changes['view shop.paid']).toBe('create')
    expect(Object.keys(changes).some((o) => o.startsWith('function shop.total_of'))).toBe(true)
    const drop = r.statements.find((st) => /DROP TABLE shop\.leftover/.test(st.query.text))
    expect(drop?.safety).toContain('destructive')
    expect(r.statements.every((st) => st.query.language === 'sql:postgresql' && st.note !== '')).toBe(true)
    // nothing ran
    const again = await port.compare(side(a, A), side(b, B))
    expect(again.statements.map((st) => st.query.text)).toEqual(r.statements.map((st) => st.query.text))
  })

  it('leaves what only the target has when dropping is off', async () => {
    const r = await port.compare(side(a, A), side(b, B), { drop: 'false' })
    expect(r.statements.some((st) => /DROP TABLE shop\.leftover/.test(st.query.text))).toBe(false)
    expect(r.differences.find((d) => d.object === 'table shop.leftover')).toBeUndefined()
  })

  it('gives statements that close the difference and keep the rows', async () => {
    const r = await port.compare(side(a, A), side(b, B))
    await run(B, r)
    const after = await port.compare(side(a, A), side(b, B))
    expect(after.statements.map((st) => st.query.text)).toEqual([])
    expect(after.differences).toEqual([])
    const back = await port.compare(side(b, B), side(a, A))
    expect(back.statements).toEqual([])
    let rows = 0
    for await (const item of b.execute({
      language: 'sql:postgresql',
      text: "SELECT 1 FROM shop.orders o JOIN shop.customers c ON c.id = o.customer_id WHERE c.name = 'Ada' AND o.total = 12.50",
    }))
      if (item.kind === 'rows') rows += item.rows.length
    expect(rows).toBe(1)
  })

  it('refuses sides that do not go together', async () => {
    await expect(port.compare(side(a, A, 'shop'), side(b, B))).rejects.toThrow(/schema with a schema/)
    await expect(port.compare(side(a, B), side(b, B))).rejects.toThrow(/connection is to the database/)
    await expect(port.compare(side(a, A), side(a, A))).rejects.toThrow(/a connection each/)
    await expect(port.compare(side(a, A), side(b, B), { nope: 'true' })).rejects.toThrow(/no option/)
  })
})

describe('comparing two schemas', () => {
  it('compares schemas of the same name across databases', async () => {
    await admin(A, 'ALTER TABLE shop.customers ADD COLUMN phone text')
    const r = await port.compare(side(a, A, 'shop'), side(b, B, 'shop'))
    expect(r.statements.map((st) => st.query.text)).toEqual([
      'ALTER TABLE shop.customers ADD COLUMN phone text;',
    ])
    await run(B, r)
  })

  it('compares schemas of different names in one database, reading the source under the other name', async () => {
    await admin(A, 'CREATE SCHEMA staging')
    await admin(A, 'CREATE TABLE staging.customers (id integer PRIMARY KEY)')
    const a2 = await engine.connector.open(request(dbScope(A)))
    try {
      const r = await port.compare(side(a, A, 'shop'), side(a2, A, 'staging'))
      expect(r.warnings[0]).toMatch(/was read as "staging"/)
      expect(r.refused).toEqual([])
      const texts = r.statements
        // the function's body is text: it still names the other schema, and the warning says so
        .filter((st) => !/FUNCTION/.test(st.query.text))
        .map((st) => st.query.text)
        .join('\n')
      expect(texts).toMatch(/CREATE TABLE staging\.orders/)
      expect(texts).not.toMatch(/shop\./)
      await run(A, r)
      const after = await port.compare(side(a, A, 'shop'), side(a2, A, 'staging'))
      expect(after.statements).toEqual([])
      // the rename was taken back
      const back = await port.compare(side(a, A, 'shop'), side(b, B, 'shop'))
      expect(back.statements).toEqual([])
    } finally {
      a2.release()
    }
  })

  it('says what is missing when the schema does not exist', async () => {
    const a2 = await engine.connector.open(request(dbScope(A)))
    try {
      await expect(port.compare(side(a, A, 'nowhere'), side(a2, A, 'staging'))).rejects.toThrow(
        /no schema "nowhere"/,
      )
    } finally {
      a2.release()
    }
  })
})
