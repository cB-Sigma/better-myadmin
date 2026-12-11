import { afterAll, describe, expect, it } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../tests/pg/support/database.ts'
import { firstDifference, pgDumpSchema } from '../../../tests/pg/support/dump.ts'
import { snapshotOf, withConnection } from '../../pg-ddl/oracle/support.ts'
import {
  type Plan,
  apply,
  dependentsOf,
  describeObject as name,
  planCreate,
  planDrop,
  planRefresh,
  planReindex,
  planSecurityLabel,
  planTruncate,
} from '../src/index.ts'
import { run, value } from './support.ts'

afterAll(dropCreatedDatabases)

const SHOP = `
  CREATE TABLE customer (id integer PRIMARY KEY, email text);
  CREATE TABLE orders (id bigserial PRIMARY KEY, customer integer REFERENCES customer, total numeric);
  CREATE INDEX orders_customer ON orders (customer);
  CREATE VIEW totals AS SELECT customer, sum(total) AS total FROM orders GROUP BY customer;
  CREATE VIEW big AS SELECT * FROM totals WHERE total > 100;
  CREATE MATERIALIZED VIEW mv AS SELECT customer, count(*) AS n FROM orders GROUP BY customer;
  CREATE UNIQUE INDEX mv_customer ON mv (customer);
  CREATE TYPE mood AS ENUM ('ok', 'bad');
  CREATE FUNCTION f(m mood) RETURNS text LANGUAGE sql AS 'SELECT m::text';
  CREATE TABLE feelings (m mood DEFAULT 'ok');
  INSERT INTO customer VALUES (1, 'a'), (2, 'b');
  INSERT INTO orders (customer, total) VALUES (1, 10), (1, 20), (2, 5);`

const key = (objects: Awaited<ReturnType<typeof snapshotOf>>['objects'], described: string): string => {
  const o = objects.find((x) => name(x) === described)
  if (!o) throw new Error(`no ${described}`)
  return o.key
}
const applied = (db: string, p: Pick<Plan, 'statements'>) => withConnection(db, (conn) => apply(conn, p))

describe('operations', () => {
  it('drops with what depends on the object listed, and CASCADE said out loud', async () => {
    const db = await createDatabase('alter_ops')
    await run(db, SHOP)
    const { objects } = await snapshotOf(db)

    const view = key(objects, 'view public.totals')
    expect(dependentsOf(objects, view).map(name)).toEqual(['view public.big'])
    const refused = planDrop(objects, view)
    expect(refused.statements).toEqual([])
    expect(refused.refused[0]).toContain('view public.big depends on it')
    const cascade = planDrop(objects, view, { cascade: true })
    expect(cascade.statements.map((s) => [s.sql, s.safety])).toEqual([
      ['DROP VIEW public.totals CASCADE', ['destructive']],
    ])
    expect(cascade.statements[0]?.note).toContain('view public.big')
    expect((await applied(db, cascade)).ok).toBe(true)
    expect(await value(db, "SELECT count(*) FROM pg_views WHERE schemaname = 'public'")).toBe('0')

    // a table's own indexes, constraints and sequences are part of it; what points at it is not
    const customer = key(objects, 'table public.customer')
    expect(dependentsOf(objects, customer).map(name)).toEqual([
      'constraint orders_customer_fkey on public.orders',
    ])
    expect(planDrop(objects, customer).refused[0]).toContain('orders_customer_fkey')
    expect(planDrop(objects, key(objects, 'table public.orders')).refused[0]).toContain(
      'materialized view public.mv',
    )

    // a type: the function and the table column that are of it
    const mood = key(objects, 'type public.mood')
    expect(dependentsOf(objects, mood).map(name).sort()).toEqual([
      'function public.f(m public.mood)',
      'table public.feelings',
    ])
    const dropType = planDrop(objects, mood, { cascade: true })
    expect((await applied(db, dropType)).ok).toBe(true)
    expect(
      await value(db, "SELECT count(*) FROM information_schema.columns WHERE table_name = 'feelings'"),
    ).toBe('0')

    // an index that nothing needs goes without CASCADE, concurrently when asked
    const index = planDrop(objects, key(objects, 'index public.orders_customer'), { concurrently: true })
    expect(index.statements.map((s) => [s.sql, s.safety])).toEqual([
      ['DROP INDEX CONCURRENTLY public.orders_customer', ['destructive', 'non-transactional']],
    ])
    expect((await applied(db, index)).ok).toBe(true)
  })

  it('truncates, reindexes and refreshes', async () => {
    const db = await createDatabase('alter_ops')
    await run(db, SHOP)
    const reindex = planReindex({ kind: 'table', schema: 'public', name: 'orders' }, { concurrently: true })
    expect(reindex.statements.map((s) => [s.sql, s.safety])).toEqual([
      ['REINDEX TABLE CONCURRENTLY public.orders', ['non-transactional', 'scan']],
    ])
    expect((await applied(db, reindex)).ok).toBe(true)
    expect(
      (await applied(db, planReindex({ kind: 'index', schema: 'public', name: 'orders_customer' }))).ok,
    ).toBe(true)
    expect((await applied(db, planReindex({ kind: 'schema', schema: null, name: 'public' }))).ok).toBe(true)

    await run(db, 'INSERT INTO orders (customer, total) VALUES (2, 7)')
    const refresh = planRefresh({ schema: 'public', name: 'mv' }, { concurrently: true })
    expect(refresh.statements[0]?.sql).toBe('REFRESH MATERIALIZED VIEW CONCURRENTLY public.mv')
    expect((await applied(db, refresh)).ok).toBe(true)
    expect(await value(db, 'SELECT n FROM mv WHERE customer = 2')).toBe('2')
    expect((await applied(db, planRefresh({ schema: 'public', name: 'mv' }, { withData: false }))).ok).toBe(
      true,
    )
    expect(await value(db, "SELECT ispopulated FROM pg_matviews WHERE matviewname = 'mv'")).toBe('f')

    const alone = planTruncate([{ schema: 'public', name: 'customer' }])
    expect(alone.statements[0]?.safety).toEqual(['destructive'])
    const blocked = await applied(db, alone)
    expect(blocked.ok).toBe(false)
    expect(blocked.advice).toBe('Nothing was changed.')
    const both = planTruncate([{ schema: 'public', name: 'customer' }], {
      cascade: true,
      restartIdentity: true,
    })
    expect(both.statements[0]?.sql).toBe('TRUNCATE TABLE public.customer RESTART IDENTITY CASCADE')
    expect((await applied(db, both)).ok).toBe(true)
    expect(await value(db, 'SELECT (SELECT count(*) FROM orders) + (SELECT count(*) FROM customer)')).toBe(
      '0',
    )
    await run(db, 'INSERT INTO customer VALUES (1); INSERT INTO orders (customer) VALUES (1)')
    expect(await value(db, 'SELECT id FROM orders')).toBe('1')

    expect(
      planSecurityLabel('TABLE public.orders', 'sepgsql', 'system_u:object_r:sepgsql_table_t:s0')
        .statements[0]?.sql,
    ).toBe("SECURITY LABEL FOR sepgsql ON TABLE public.orders IS 'system_u:object_r:sepgsql_table_t:s0'")
  })

  it('creates a whole database again from its snapshot', async () => {
    const source = await createDatabase('alter_ops')
    await run(source, SHOP)
    const snap = await snapshotOf(source)
    const copy = await createDatabase('alter_ops')
    const p = planCreate(snap.objects, { versionNum: snap.versionNum })
    const report = await applied(copy, p)
    expect(report.failed).toBeNull()
    expect(
      firstDifference(
        await pgDumpSchema(copy, { owners: true }),
        await pgDumpSchema(source, { owners: true }),
      ),
    ).toBeNull()
  })

  it('reports what is in effect when a statement outside a transaction fails', async () => {
    const db = await createDatabase('alter_ops')
    await run(db, 'CREATE TABLE t (a integer); INSERT INTO t VALUES (1), (1);')
    const st = (sql: string, ...safety: Plan['statements'][number]['safety']) => ({
      sql,
      safety,
      note: 'x',
      object: 't',
    })
    const p = {
      statements: [
        st('ALTER TABLE t ADD COLUMN b integer', 'metadata'),
        st('CREATE INDEX t_b ON t (b)', 'long-lock'),
        st('CREATE UNIQUE INDEX CONCURRENTLY t_a ON t (a)', 'non-transactional', 'scan'),
        st('ALTER TABLE t ADD CONSTRAINT t_a UNIQUE USING INDEX t_a', 'metadata'),
        st('ALTER TABLE t ADD COLUMN c integer', 'metadata'),
      ],
    }
    const report = await applied(db, p)
    expect(report).toMatchObject({ ok: false, done: [0, 1], rolledBack: [], pending: [3, 4] })
    expect(report.failed?.index).toBe(2)
    expect(report.advice).toContain('2 of 5 statements are in effect')
    expect(report.advice).toContain('INVALID index')
    expect(
      await value(
        db,
        "SELECT string_agg(attname, ',' ORDER BY attnum) FROM pg_attribute WHERE attrelid = 't'::regclass AND attnum > 0",
      ),
    ).toBe('a,b')

    await run(db, 'DROP INDEX t_a')

    // a failure inside a transactional run takes the whole run back, and nothing after it is tried
    const q = {
      statements: [
        st('ALTER TABLE t ADD COLUMN d integer', 'metadata'),
        st('ALTER TABLE t ALTER COLUMN b TYPE bigint', 'rewrite'),
        st('ALTER TABLE t ADD CONSTRAINT never CHECK (a > 1)', 'long-lock'),
        st('DROP INDEX CONCURRENTLY t_b', 'non-transactional'),
      ],
    }
    const second = await applied(db, q)
    expect(second).toMatchObject({
      ok: false,
      done: [],
      rolledBack: [0, 1],
      pending: [3],
      advice: 'Nothing was changed.',
    })
    expect(second.failed?.index).toBe(2)
    expect(
      await value(
        db,
        "SELECT format_type(atttypid, atttypmod) FROM pg_attribute WHERE attrelid = 't'::regclass AND attname = 'b'",
      ),
    ).toBe('integer')
  })
})
