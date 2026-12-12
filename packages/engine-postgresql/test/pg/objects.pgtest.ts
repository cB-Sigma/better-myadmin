import { type Cell, type ObjectRef, ref } from '@bettermyadmin/engine-api'
import type { DdlPort, Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import { PG_OBJECT_KINDS, planChange } from '../../src/server/objects/index.ts'
import { admin, dbScope, dropDatabase, freshDatabase, named, request } from './support.ts'

const DB = named(`objects_${process.pid}`)
const engine = createPostgresqlEngine()
const ddl = engine.feature('ddl') as DdlPort
const at = (...path: [string, string][]): ObjectRef => ref(1, ['database', DB], ['schema', 'app'], ...path)
const rows = (...items: Array<Record<string, Cell>>): Cell => ({ list: items.map((map) => ({ map })) })
const listed = (c: Cell | undefined): Array<Record<string, Cell>> =>
  c !== null && typeof c === 'object' && 'list' in c
    ? c.list.map((i) => (i as { map: Record<string, Cell> }).map)
    : []
const sql = (qs: { text: string }[]): string[] =>
  qs.map((q) =>
    q.text
      .split('\n')
      .filter((l) => !l.startsWith('--'))
      .join('\n'),
  )

let s: Session
const value = async (text: string): Promise<string | null> => {
  let out: string | null = null
  for await (const item of s.execute({ language: 'sql:postgresql', text })) {
    if (item.kind === 'rows' && item.rows[0]) out = item.rows[0][0] as string | null
  }
  return out
}
const create = (r: ObjectRef, kind: string, values: Record<string, Cell>) =>
  ddl.apply(s, { ref: r, before: null, after: { kind, values } })
const alter = async (
  r: ObjectRef,
  change: (v: Record<string, Cell>) => Record<string, Cell>,
  how: 'apply' | 'script' = 'apply',
) => {
  const before = await ddl.properties(s, r)
  return ddl[how](s, { ref: r, before, after: { kind: before.kind, values: change({ ...before.values }) } })
}

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(DB, 'CREATE SCHEMA app')
  s = await engine.connector.open(request(dbScope(DB)))
})
afterAll(async () => {
  s.release()
  await engine.connector.closeAll()
  await dropDatabase(DB)
})

describe('object kinds of the change planner', () => {
  it('describes every kind as a form', () => {
    const kinds = ddl.kinds(s)
    expect(kinds.map((k) => k.kind)).toEqual([
      'database',
      'schema',
      'extension',
      'sequence',
      // no procedure of its own: the function's kind covers it
      ...PG_OBJECT_KINDS,
    ])
    // a procedure has the function's form, which says so: it is not listed again as read only
    expect(kinds.find((k) => k.kind === 'function')?.covers).toContain('procedure')
    // a user mapping is named by its role and server
    for (const k of kinds.filter((x) => PG_OBJECT_KINDS.includes(x.kind) && x.kind !== 'user-mapping')) {
      expect(k.properties.find((p) => p.name === 'name')?.required, k.kind).toBe(true)
      for (const p of k.properties)
        if (p.type === 'select') expect(p.options?.length, `${k.kind}.${p.name}`).toBeGreaterThan(0)
    }
    const table = kinds.find((k) => k.kind === 'table')
    expect(table?.properties.find((p) => p.name === 'columns')?.item?.map((p) => p.name)).toContain('type')
    expect(kinds.find((k) => k.kind === 'function')?.covers).toContain('procedure')
  })

  it('creates a table from the form and reads it back', async () => {
    const r = at(['table', 'orders'])
    const done = await create(r, 'table', {
      name: 'orders',
      comment: 'what was ordered',
      columns: rows(
        { name: 'id', type: 'bigint', identity: 'a' },
        { name: 'customer', type: 'text', notNull: 'true', comment: 'who' },
        { name: 'qty', type: 'integer', default: '1' },
        { name: 'note', type: 'character varying(20)' },
      ),
      options: 'fillfactor=80',
    })
    expect(sql(done)[0]).toContain('CREATE TABLE app.orders')
    const now = await ddl.properties(s, r)
    expect(now.values.comment).toBe('what was ordered')
    expect(now.values.options).toBe('fillfactor=80')
    expect(listed(now.values.columns).map((c) => [c.name, c.type, c.notNull, c.identity])).toEqual([
      ['id', 'bigint', 'true', 'a'],
      ['customer', 'text', 'true', ''],
      ['qty', 'integer', 'false', ''],
      ['note', 'character varying(20)', 'false', ''],
    ])
    expect(listed(now.values.columns)[1]?.comment).toBe('who')
    expect((await ddl.list(s, at(), 'table')).map((o) => o.label)).toEqual(['orders'])
    // nothing changed: nothing to do
    expect(await alter(r, (v) => v, 'script')).toEqual([])
  })

  it('previews an alteration with what each statement costs, then applies it', async () => {
    const r = at(['table', 'orders'])
    await admin(DB, "INSERT INTO app.orders (customer, qty, note) VALUES ('ann', 3, '7')")
    const change = (v: Record<string, Cell>) => ({
      ...v,
      columns: rows(
        ...listed(v.columns).map((c) =>
          c.name === 'note'
            ? { ...c, name: 'priority', type: 'integer', using: 'priority::integer' }
            : c.name === 'qty'
              ? { ...c, notNull: 'true' }
              : c,
        ),
        { name: 'at', type: 'timestamp with time zone', default: 'now()' },
      ),
      rowSecurity: 'true',
    })
    const preview = await alter(r, change, 'script')
    expect(sql(preview)).toEqual([
      'ALTER TABLE app.orders RENAME COLUMN note TO priority;',
      'ALTER TABLE app.orders ADD COLUMN at timestamp with time zone DEFAULT now();',
      'ALTER TABLE app.orders ALTER COLUMN qty SET NOT NULL;',
      'ALTER TABLE app.orders ALTER COLUMN priority TYPE integer USING priority::integer;',
      'ALTER TABLE app.orders ENABLE ROW LEVEL SECURITY;',
    ])
    expect(preview[0]?.text).toMatch(/^-- \[metadata\] The values stay where they are/)
    expect(preview[2]?.text).toMatch(/^-- \[long-lock\]/)
    expect(preview[3]?.text).toMatch(/^-- \[rewrite, long-lock\]/)
    await alter(r, change)
    expect(await value('SELECT priority + 1 FROM app.orders')).toBe('8')
  })

  it('sets NOT NULL and adds constraints without long locks when asked', async () => {
    const t = at(['table', 'orders'])
    const preview = await alter(
      t,
      (v) => ({
        ...v,
        _lowLock: 'true',
        columns: rows(
          ...listed(v.columns).map((c) => (c.name === 'priority' ? { ...c, notNull: 'true' } : c)),
        ),
      }),
      'script',
    )
    expect(preview.some((q) => q.text.includes('[long-lock]'))).toBe(false)
    expect(sql(preview).join('\n')).toContain('NOT VALID')

    const c = at(['table', 'orders'], ['constraint', 'orders_pkey'])
    const done = await create(c, 'constraint', {
      name: 'orders_pkey',
      definition: 'PRIMARY KEY (id)',
      _lowLock: 'true',
    })
    expect(sql(done)).toEqual([
      'CREATE UNIQUE INDEX CONCURRENTLY orders_pkey ON app.orders (id);',
      'ALTER TABLE app.orders ADD CONSTRAINT orders_pkey PRIMARY KEY USING INDEX orders_pkey;',
    ])
    expect(done[0]?.text).toContain('[non-transactional, scan]')
    await create(at(['table', 'orders'], ['constraint', 'qty_positive']), 'constraint', {
      name: 'qty_positive',
      definition: 'CHECK (qty > 0) NOT VALID',
    })
    const validated = await alter(at(['table', 'orders'], ['constraint', 'qty_positive']), (v) => ({
      ...v,
      definition: String(v.definition).replace(' NOT VALID', ''),
    }))
    expect(sql(validated)).toEqual(['ALTER TABLE app.orders VALIDATE CONSTRAINT qty_positive;'])
    expect((await ddl.list(s, t, 'constraint')).map((o) => o.label)).toEqual(['orders_pkey', 'qty_positive'])
    await create(at(['table', 'orders'], ['constraint', 'tmp']), 'constraint', {
      name: 'tmp',
      definition: 'CHECK (qty < 1000)',
      comment: 'a cap',
    })
    const tmp = at(['table', 'orders'], ['constraint', 'tmp'])
    expect((await ddl.properties(s, tmp)).values).toEqual({
      name: 'tmp',
      definition: 'CHECK ((qty < 1000))',
      comment: 'a cap',
    })
    expect(sql(await alter(tmp, (v) => ({ ...v, name: 'cap' })))).toEqual([
      'ALTER TABLE app.orders RENAME CONSTRAINT tmp TO cap;',
    ])
    const cap = at(['table', 'orders'], ['constraint', 'cap'])
    expect(sql(await ddl.apply(s, { ref: cap, before: await ddl.properties(s, cap), after: null }))).toEqual([
      'ALTER TABLE app.orders DROP CONSTRAINT cap;',
    ])
  })

  it('creates, alters, renames and drops an index', async () => {
    const r = at(['table', 'orders'], ['index', 'orders_customer'])
    await create(r, 'index', {
      name: 'orders_customer',
      columns: 'lower(customer), qty DESC',
      where: 'qty > 0',
      method: 'btree',
    })
    const now = await ddl.properties(s, r)
    expect(now.values).toMatchObject({
      unique: 'false',
      method: 'btree',
      columns: 'lower(customer), qty DESC',
      where: 'qty > 0',
    })
    expect(sql(await alter(r, (v) => ({ ...v, options: 'fillfactor=70' })))).toEqual([
      "ALTER INDEX app.orders_customer SET (fillfactor='70');",
    ])
    expect(sql(await alter(r, (v) => ({ ...v, name: 'orders_by_customer' })))).toEqual([
      'ALTER INDEX app.orders_customer RENAME TO orders_by_customer;',
    ])
    const renamed = at(['table', 'orders'], ['index', 'orders_by_customer'])
    const rebuilt = await alter(
      renamed,
      (v) => ({ ...v, columns: 'customer', where: null, _concurrently: 'true' }),
      'script',
    )
    expect(sql(rebuilt)).toEqual([
      'DROP INDEX CONCURRENTLY app.orders_by_customer;',
      "CREATE INDEX CONCURRENTLY orders_by_customer ON app.orders USING btree (customer) WITH (fillfactor='70');",
    ])
    const before = await ddl.properties(s, renamed)
    expect(
      sql(await ddl.apply(s, { ref: renamed, before, after: null, options: { concurrently: 'true' } })),
    ).toEqual(['DROP INDEX CONCURRENTLY app.orders_by_customer;'])
  })

  it('replaces a view in place, or drops and creates it again with the views on it', async () => {
    const v = at(['view', 'big'])
    await create(v, 'view', {
      name: 'big',
      definition: 'SELECT id, customer FROM app.orders WHERE qty > 2',
      securityInvoker: 'true',
    })
    await create(at(['view', 'big_names']), 'view', {
      name: 'big_names',
      definition: 'SELECT customer FROM app.big',
    })
    const replaced = await alter(v, (x) => ({
      ...x,
      definition: 'SELECT id, customer, qty FROM app.orders WHERE qty > 2',
    }))
    expect(sql(replaced)).toHaveLength(1)
    expect(sql(replaced)[0]).toMatch(/^CREATE OR REPLACE VIEW app\.big WITH \(security_invoker='true'\) AS/)
    const recreated = await alter(v, (x) => ({ ...x, definition: 'SELECT customer, id FROM app.orders' }))
    expect(sql(recreated).slice(0, 2)).toEqual(['DROP VIEW app.big_names;', 'DROP VIEW app.big;'])
    expect(await value('SELECT count(*) FROM app.big_names')).toBe('1')
    expect((await ddl.dependencies?.(s, v))?.dependents).toEqual([at(['view', 'big_names'])])
  })

  it('refuses a drop that would take dependents along, unless CASCADE is asked for', async () => {
    const v = at(['view', 'big'])
    const before = await ddl.properties(s, v)
    await expect(ddl.script(s, { ref: v, before, after: null })).rejects.toThrow(
      /view app\.big_names depends on it/,
    )
    const cascade = await ddl.script(s, { ref: v, before, after: null, options: { cascade: 'true' } })
    expect(sql(cascade)).toEqual(['DROP VIEW app.big CASCADE;'])
    expect(cascade[0]?.text).toContain('[destructive]')
    expect(cascade[0]?.text).toContain('view app.big_names')
  })

  it('creates and replaces a function, a trigger and a policy', async () => {
    const f = at(['function', 'touch()'])
    await create(f, 'function', {
      name: 'touch',
      definition: "CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'",
      comment: 'stamps',
    })
    const replaced = await alter(f, (v) => ({
      ...v,
      definition: String(v.definition).replace('RETURN NEW', 'NEW.qty := NEW.qty; RETURN NEW'),
    }))
    expect(sql(replaced).some((t) => t.startsWith('CREATE OR REPLACE FUNCTION app.touch()'))).toBe(true)
    expect(sql(replaced).some((t) => t.startsWith('DROP'))).toBe(false)

    const tr = at(['table', 'orders'], ['trigger', 'stamp'])
    await create(tr, 'trigger', {
      name: 'stamp',
      definition:
        'CREATE TRIGGER stamp BEFORE UPDATE ON app.orders FOR EACH ROW EXECUTE FUNCTION app.touch()',
    })
    expect(sql(await alter(tr, (v) => ({ ...v, enabled: 'D' })))).toEqual([
      'ALTER TABLE app.orders DISABLE TRIGGER stamp;',
    ])
    expect((await ddl.properties(s, tr)).values.enabled).toBe('D')

    const pol = at(['table', 'orders'], ['policy', 'mine'])
    await create(pol, 'policy', { name: 'mine', command: 'r', using: 'customer = CURRENT_USER' })
    expect(sql(await alter(pol, (v) => ({ ...v, using: 'true' })))).toEqual([
      'ALTER POLICY mine ON app.orders USING (true);',
    ])
    expect(sql(await alter(pol, (v) => ({ ...v, command: 'w' }), 'script'))[0]).toBe(
      'DROP POLICY mine ON app.orders;',
    )
  })

  it('adds and renames enum labels and says why one cannot be removed', async () => {
    const t = at(['type', 'status'])
    await create(t, 'type', { name: 'status', variety: 'e', labels: 'new\npaid' })
    await admin(DB, 'ALTER TABLE app.orders ADD COLUMN status app.status')
    expect(sql(await alter(t, (v) => ({ ...v, labels: 'new\npaid\nsent' })))).toEqual([
      "ALTER TYPE app.status ADD VALUE 'sent' AFTER 'paid';",
    ])
    expect(sql(await alter(t, (v) => ({ ...v, labels: 'new\npaid\nshipped' })))).toEqual([
      "ALTER TYPE app.status RENAME VALUE 'sent' TO 'shipped';",
    ])
    await expect(alter(t, (v) => ({ ...v, labels: 'new\nshipped' }), 'script')).rejects.toThrow(
      /cannot remove a label from an enum \('paid'\)/,
    )
  })

  it('reports how far a change got when a statement outside a transaction fails', async () => {
    await admin(DB, "INSERT INTO app.orders (customer, qty, priority) VALUES ('ann', 1, 1)")
    const c = at(['table', 'orders'], ['constraint', 'one_per_customer'])
    await expect(
      create(c, 'constraint', {
        name: 'one_per_customer',
        definition: 'UNIQUE (customer)',
        _lowLock: 'true',
      }),
    ).rejects.toThrow(/statement 1: CREATE UNIQUE INDEX CONCURRENTLY.*INVALID index/s)
    await admin(DB, 'DROP INDEX app.one_per_customer')
    // the same change in one transaction leaves nothing behind
    await expect(
      create(c, 'constraint', { name: 'one_per_customer', definition: 'UNIQUE (customer)' }),
    ).rejects.toThrow(/Nothing was changed/)
    expect(await value("SELECT count(*) FROM pg_class WHERE relname = 'one_per_customer'")).toBe('0')
  })

  it('gives the plan itself, with the classes as data', async () => {
    const r = at(['table', 'orders'])
    const before = await ddl.properties(s, r)
    const p = await planChange(s, {
      ref: r,
      before,
      after: { kind: 'table', values: { ...before.values, unlogged: 'true' } },
    })
    expect(p.statements.map((x) => [x.sql, x.safety])).toEqual([
      ['ALTER TABLE app.orders SET UNLOGGED', ['rewrite', 'long-lock']],
    ])
  })

  it('creates an event trigger below the database and drops it', async () => {
    await admin(
      DB,
      "CREATE FUNCTION app.on_ddl() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN NULL; END'",
    )
    const e = ref(1, ['database', DB], ['event-trigger', 'audit'])
    await create(e, 'event-trigger', {
      name: 'audit',
      event: 'ddl_command_end',
      tags: 'CREATE TABLE',
      function: 'app.on_ddl',
    })
    expect(sql(await alter(e, (v) => ({ ...v, enabled: 'D' })))).toEqual([
      'ALTER EVENT TRIGGER audit DISABLE;',
    ])
    const before = await ddl.properties(s, e)
    expect(sql(await ddl.apply(s, { ref: e, before, after: null }))).toEqual(['DROP EVENT TRIGGER audit;'])
  })

  it('still serves the kinds of the port it wraps', async () => {
    const seq = at(['sequence', 'ticket'])
    await ddl.apply(s, { ref: seq, before: null, after: { kind: 'sequence', values: { name: 'ticket' } } })
    expect((await ddl.properties(s, seq)).kind).toBe('sequence')
  })
})
