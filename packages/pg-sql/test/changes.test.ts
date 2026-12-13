import { describe, expect, it } from 'vitest'
import { changedRelations } from '../src/changes.ts'

/** Which relations a statement changes, as far as its words tell (the source of tracking). */
const of = (sql: string) =>
  changedRelations(sql).map(
    (c) => `${c.operation} ${c.name.join('.')}${c.creates ? ' +' : ''}${c.viaIndex ? ' (index)' : ''}`,
  )
const effect = (sql: string) => changedRelations(sql).map((c) => c.effect)

describe('data', () => {
  it.each([
    ['INSERT INTO orders (id) VALUES (1)', ['INSERT orders']],
    ['insert into app.orders select * from x', ['INSERT app.orders']],
    ['UPDATE ONLY app."Order Lines" SET n = 1', ['UPDATE app.Order Lines']],
    ['UPDATE orders AS o SET n = 1 FROM other WHERE true', ['UPDATE orders']],
    ['DELETE FROM ONLY orders WHERE id = 1', ['DELETE orders']],
    ['MERGE INTO stock s USING incoming i ON s.id = i.id WHEN MATCHED THEN DO NOTHING', ['MERGE stock']],
    ['TRUNCATE TABLE ONLY a, b.c * , "D" RESTART IDENTITY', ['TRUNCATE a', 'TRUNCATE b.c', 'TRUNCATE D']],
    ['TRUNCATE a;', ['TRUNCATE a']],
    ['COPY orders (id, n) FROM STDIN', ['COPY orders']],
    ['COPY orders TO STDOUT', []],
    ['COPY (SELECT 1) TO STDOUT', []],
    ['WITH gone AS (DELETE FROM a RETURNING *) INSERT INTO b SELECT * FROM gone', ['INSERT b']],
    ['/* c */ INSERT /* d */ INTO -- e\n orders DEFAULT VALUES', ['INSERT orders']],
  ])('%s', (sql, expected) => {
    expect(of(sql)).toEqual(expected)
    expect(effect(sql).every((e) => e === 'data')).toBe(true)
  })

  it('folds unquoted names and keeps quoted ones, doubled quotes included', () => {
    expect(changedRelations('INSERT INTO App."Or""ders" DEFAULT VALUES')[0]?.name).toEqual(['app', 'Or"ders'])
  })
})

describe('structure', () => {
  it.each([
    ['CREATE TABLE orders (id int)', ['CREATE TABLE orders +']],
    ['CREATE UNLOGGED TABLE IF NOT EXISTS app.orders (id int)', ['CREATE TABLE app.orders +']],
    ['CREATE TEMP TABLE t AS SELECT 1', ['CREATE TABLE t +']],
    ['CREATE OR REPLACE VIEW v AS SELECT 1', ['CREATE VIEW v +']],
    ['CREATE MATERIALIZED VIEW IF NOT EXISTS mv AS SELECT 1', ['CREATE MATERIALIZED VIEW mv +']],
    ['CREATE FOREIGN TABLE ft (id int) SERVER s', ['CREATE FOREIGN TABLE ft +']],
    ['ALTER TABLE IF EXISTS ONLY app.orders ADD COLUMN n int', ['ALTER TABLE app.orders']],
    ['ALTER TABLE orders RENAME TO old_orders', ['RENAME TABLE orders']],
    ['ALTER TABLE orders RENAME COLUMN a TO b', ['ALTER TABLE orders']],
    ['ALTER MATERIALIZED VIEW mv SET (fillfactor = 70)', ['ALTER MATERIALIZED VIEW mv']],
    ['DROP TABLE IF EXISTS a, b.c CASCADE', ['DROP TABLE a', 'DROP TABLE b.c']],
    ['DROP VIEW v', ['DROP VIEW v']],
    ['CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS i ON ONLY app.orders (id)', ['CREATE INDEX app.orders']],
    ['CREATE INDEX ON orders USING gin (doc)', ['CREATE INDEX orders']],
    ['DROP INDEX CONCURRENTLY IF EXISTS app.i, j', ['DROP INDEX app.i (index)', 'DROP INDEX j (index)']],
    ['ALTER INDEX i RENAME TO j', ['ALTER INDEX i (index)']],
    ['COMMENT ON TABLE app.orders IS $$x$$', ['COMMENT app.orders']],
    ['COMMENT ON COLUMN app.orders.id IS NULL', ['COMMENT app.orders']],
    [
      'CREATE TRIGGER t BEFORE UPDATE OF a, b OR INSERT ON app.orders FOR EACH ROW EXECUTE FUNCTION f()',
      ['CREATE TRIGGER app.orders'],
    ],
    ['DROP TRIGGER IF EXISTS t ON orders', ['DROP TRIGGER orders']],
  ])('%s', (sql, expected) => {
    expect(of(sql)).toEqual(expected)
    expect(effect(sql).every((e) => e === 'structure')).toBe(true)
  })
})

describe('what it does not answer for', () => {
  it.each([
    'SELECT * FROM orders',
    'SELECT * INTO copy FROM orders',
    'CREATE SCHEMA app',
    'CREATE FUNCTION f() RETURNS void LANGUAGE sql AS $$ DELETE FROM orders $$',
    'DO $$ BEGIN DELETE FROM orders; END $$',
    'GRANT SELECT ON orders TO PUBLIC',
    'VACUUM orders',
    'COMMENT ON COLUMN id IS NULL',
    'INSERT INTO U&"d\\0061t" VALUES (1)',
    'UPDATE',
    '',
    'DROP MATERIALIZED TABLE x',
  ])('%s', (sql) => {
    expect(changedRelations(sql)).toEqual([])
  })
})
