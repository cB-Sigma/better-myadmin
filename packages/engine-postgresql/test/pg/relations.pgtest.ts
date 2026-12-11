import { type ObjectRef, ref } from '@bettermyadmin/engine-api'
import type { DdlPort, Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import { defaultRelationName } from '../../src/server/objects/relations.ts'
import { admin, dbScope, dropDatabase, freshDatabase, named, request } from './support.ts'

const DB = named(`relations_${process.pid}`)
const engine = createPostgresqlEngine()
const ddl = engine.feature('ddl') as DdlPort
const table = (schema: string, name: string): ObjectRef =>
  ref(1, ['database', DB], ['schema', schema], ['table', name])
const text = (qs: readonly { text: string }[]): string => qs.map((q) => q.text).join('\n')

let s: Session
const value = async (query: string): Promise<string | null> => {
  let out: string | null = null
  for await (const item of s.execute({ language: 'sql:postgresql', text: query })) {
    if (item.kind === 'rows' && item.rows[0]) out = item.rows[0][0] as string | null
  }
  return out
}
const constraints = (name: string) =>
  value(
    `SELECT string_agg(pg_get_constraintdef(c.oid), '; ' ORDER BY c.conname) FROM pg_constraint c
     WHERE c.conrelid = '${name}'::regclass AND c.contype = 'f'`,
  )

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    DB,
    `CREATE SCHEMA app; CREATE SCHEMA "Other one";
     CREATE TABLE app.customers (id integer PRIMARY KEY, name text);
     CREATE TABLE app.orders (id integer PRIMARY KEY, customer_id integer);
     CREATE TABLE app.items (order_id integer, line integer, PRIMARY KEY (order_id, line));
     CREATE TABLE "Other one"."Notes" ("Order" integer, "Line" integer, customer integer)`,
  )
  s = await engine.connector.open(request(dbScope(DB)))
})
afterAll(async () => {
  s.release()
  await engine.connector.closeAll()
  await dropDatabase(DB)
})

describe('relations of a diagram', () => {
  it('offers the referential actions', () => {
    expect(ddl.relationRules?.(s)).toEqual(['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'])
  })

  it('names a foreign key as the server would', () => {
    expect(defaultRelationName('orders', ['customer_id'])).toBe('orders_customer_id_fkey')
    const long = defaultRelationName('t'.repeat(80), ['c'])
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(63)
    expect(long.endsWith('_fkey')).toBe(true)
  })

  it('adds a foreign key as a change of the constraint kind, previewed before it runs', async () => {
    const change = await ddl.relationChange?.(s, {
      action: 'add',
      source: table('app', 'orders'),
      fields: ['customer_id'],
      target: table('app', 'customers'),
      targetFields: ['id'],
      onDelete: 'cascade',
    })
    if (change === undefined) throw new Error('no relationChange')
    expect(change.before).toBeNull()
    expect(change.ref.path.at(-1)).toEqual({ kind: 'constraint', name: 'orders_customer_id_fkey' })
    const script = text(await ddl.script(s, change))
    expect(script).toContain('ALTER TABLE ONLY app.orders')
    expect(script).toContain('-- [long-lock]')
    expect(script).toContain('FOREIGN KEY (customer_id) REFERENCES app.customers (id) ON DELETE CASCADE')
    expect(await constraints('app.orders')).toBeNull()
    await ddl.apply(s, change)
    expect(await constraints('app.orders')).toBe(
      'FOREIGN KEY (customer_id) REFERENCES app.customers(id) ON DELETE CASCADE',
    )
  })

  it('references several columns and another schema, names quoted', async () => {
    const change = await ddl.relationChange?.(s, {
      action: 'add',
      source: table('Other one', 'Notes'),
      fields: ['Order', 'Line'],
      target: table('app', 'items'),
      targetFields: ['order_id', 'line'],
      onUpdate: 'NO ACTION',
    })
    if (change === undefined) throw new Error('no relationChange')
    await ddl.apply(s, change)
    expect(await constraints('"Other one"."Notes"')).toBe(
      'FOREIGN KEY ("Order", "Line") REFERENCES app.items(order_id, line)',
    )
    const described = await engine.catalog.describe(s, table('Other one', 'Notes'))
    expect(described.relations).toHaveLength(1)
    expect(described.relations[0]?.fields).toEqual([['Order'], ['Line']])
    expect(described.relations[0]?.target.path.map((p) => p.name)).toEqual([DB, 'app', 'items'])
  })

  it('drops a foreign key by its name', async () => {
    const change = await ddl.relationChange?.(s, {
      action: 'drop',
      source: table('app', 'orders'),
      name: 'orders_customer_id_fkey',
    })
    if (change === undefined) throw new Error('no relationChange')
    expect(change.after).toBeNull()
    expect(text(await ddl.script(s, change))).toContain('DROP CONSTRAINT orders_customer_id_fkey')
    await ddl.apply(s, change)
    expect(await constraints('app.orders')).toBeNull()
  })

  it('refuses what is no foreign key', async () => {
    const add = (over: Record<string, unknown>) =>
      ddl.relationChange?.(s, {
        action: 'add',
        source: table('app', 'orders'),
        fields: ['customer_id'],
        target: table('app', 'customers'),
        targetFields: ['id'],
        ...over,
      } as never)
    await expect(add({ targetFields: ['id', 'name'] })).rejects.toThrow(/as many columns/)
    await expect(add({ onDelete: 'CASCADE; DROP TABLE app.orders' })).rejects.toThrow(/referential action/)
    await expect(
      add({ target: ref(1, ['database', 'elsewhere'], ['schema', 'app'], ['table', 'customers']) }),
    ).rejects.toThrow(/same database/)
    await expect(add({ source: ref(1, ['database', DB], ['schema', 'app']) })).rejects.toThrow(/addressed/)
  })
})
