import { afterAll, describe, expect } from 'vitest'
import { dropCreatedDatabases } from '../../../tests/pg/support/database.ts'
import { type Scenario, scenarios, sqlOf } from './support.ts'

afterAll(dropCreatedDatabases)

const T = 'CREATE TABLE t (id integer NOT NULL, name text, qty integer);'
const TF = `CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';`

const views: Scenario[] = [
  { name: 'create a view', setup: T, from: '', to: 'CREATE VIEW v AS SELECT id, name FROM t WHERE qty > 0;' },
  {
    name: 'create a view with options and a comment',
    setup: T,
    from: '',
    to: `CREATE VIEW v WITH (security_barrier = true, security_invoker = true) AS SELECT id FROM t; COMMENT ON VIEW v IS 'safe';`,
  },
  {
    name: 'create a view with a check option',
    setup: T,
    from: '',
    to: 'CREATE VIEW v AS SELECT id, qty FROM t WHERE qty > 0 WITH LOCAL CHECK OPTION;',
  },
  {
    name: 'create a recursive view over a view',
    setup: T,
    from: '',
    to: 'CREATE VIEW a AS SELECT id FROM t; CREATE VIEW b AS WITH RECURSIVE r(n) AS (SELECT id FROM a UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT n FROM r;',
  },
  {
    name: 'replace the query of a view (same columns)',
    setup: T,
    from: 'CREATE VIEW v AS SELECT id, name FROM t;',
    to: 'CREATE VIEW v AS SELECT id, name FROM t WHERE qty > 5;',
    check: (p) => expect(sqlOf(p)[0]).toMatch(/^CREATE OR REPLACE VIEW public\.v AS/),
  },
  {
    name: 'replace a view adding a column at the end',
    setup: T,
    from: 'CREATE VIEW v AS SELECT id, name FROM t;',
    to: 'CREATE VIEW v AS SELECT id, name, qty FROM t;',
    check: (p) => expect(p.statements).toHaveLength(1),
  },
  {
    name: 'replace a view another view depends on',
    setup: T,
    from: 'CREATE VIEW v AS SELECT id, name FROM t; CREATE VIEW w AS SELECT id FROM v;',
    to: 'CREATE VIEW v AS SELECT id, name FROM t WHERE id > 0; CREATE VIEW w AS SELECT id FROM v;',
    check: (p) => expect(p.statements).toHaveLength(1),
  },
  {
    name: 'a view whose columns change is dropped and created again',
    setup: T,
    from: 'CREATE VIEW v AS SELECT id, name FROM t;',
    to: 'CREATE VIEW v AS SELECT name, id FROM t;',
    check: (p) => expect(sqlOf(p)[0]).toBe('DROP VIEW public.v'),
  },
  {
    name: 'a view whose column type changes, with the views on it',
    setup: T,
    from: 'CREATE VIEW v AS SELECT id, qty FROM t; CREATE VIEW w AS SELECT qty FROM v; CREATE VIEW x AS SELECT * FROM w;',
    to: 'CREATE VIEW v AS SELECT id, qty::bigint AS qty FROM t; CREATE VIEW w AS SELECT qty FROM v; CREATE VIEW x AS SELECT * FROM w;',
    check: (p) =>
      expect(sqlOf(p).slice(0, 3)).toEqual([
        'DROP VIEW public.x',
        'DROP VIEW public.w',
        'DROP VIEW public.v',
      ]),
  },
  {
    name: 'a view loses a column',
    setup: T,
    from: 'CREATE VIEW v AS SELECT id, name, qty FROM t;',
    to: 'CREATE VIEW v AS SELECT id, name FROM t;',
  },
  {
    name: 'set and reset view options',
    setup: T,
    from: 'CREATE VIEW v WITH (security_barrier = true) AS SELECT id FROM t;',
    to: 'CREATE VIEW v WITH (security_invoker = true, check_option = cascaded) AS SELECT id FROM t;',
  },
  {
    name: 'replace a view and change its options at once',
    setup: T,
    from: 'CREATE VIEW v WITH (security_barrier = true) AS SELECT id FROM t;',
    to: 'CREATE VIEW v WITH (security_invoker = true) AS SELECT id FROM t WHERE id > 1;',
  },
  {
    name: 'a column default on a view',
    setup: T,
    from: 'CREATE VIEW v AS SELECT id, name FROM t;',
    to: `CREATE VIEW v AS SELECT id, name FROM t; ALTER VIEW v ALTER COLUMN name SET DEFAULT 'x';`,
  },
  {
    name: 'rename a view',
    setup: T,
    from: 'CREATE VIEW v AS SELECT id FROM t;',
    to: 'CREATE VIEW w AS SELECT id FROM t;',
    renames: [{ from: 'view:public.v', to: 'view:public.w' }],
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER VIEW public.v RENAME TO w']),
  },
  {
    name: 'move a view to another schema and change its owner',
    setup: `${T} CREATE SCHEMA app;`,
    from: 'CREATE VIEW v AS SELECT id FROM t;',
    to: 'CREATE VIEW app.v AS SELECT id FROM t; ALTER VIEW app.v OWNER TO bma_test;',
    renames: [{ from: 'view:public.v', to: 'view:app.v' }],
  },
  {
    name: 'drop a view with a view on it',
    setup: T,
    from: 'CREATE VIEW v AS SELECT id FROM t; CREATE VIEW w AS SELECT id FROM v;',
    to: '',
  },
  {
    name: 'drop a view another keeps using, redefined',
    setup: T,
    from: 'CREATE VIEW v AS SELECT id FROM t; CREATE VIEW w AS SELECT id FROM v;',
    to: 'CREATE VIEW w AS SELECT id FROM t;',
  },
  {
    name: 'create a materialized view with an index',
    setup: T,
    from: '',
    to: 'CREATE MATERIALIZED VIEW mv AS SELECT id, count(*) AS n FROM t GROUP BY id; CREATE UNIQUE INDEX mv_id ON mv (id);',
  },
  {
    name: 'create a materialized view without data and with options',
    setup: T,
    from: '',
    to: 'CREATE MATERIALIZED VIEW mv WITH (fillfactor = 80) AS SELECT id FROM t WITH NO DATA;',
  },
  {
    name: 'change the query of a materialized view (its index comes back)',
    setup: T,
    from: 'CREATE MATERIALIZED VIEW mv AS SELECT id, name FROM t; CREATE INDEX mv_id ON mv (id);',
    to: 'CREATE MATERIALIZED VIEW mv AS SELECT id, name FROM t WHERE qty > 0; CREATE INDEX mv_id ON mv (id);',
    check: (p) => expect(sqlOf(p)[0]).toBe('DROP INDEX public.mv_id'),
  },
  {
    name: 'populate a materialized view',
    setup: T,
    from: 'CREATE MATERIALIZED VIEW mv AS SELECT id FROM t WITH NO DATA;',
    to: 'CREATE MATERIALIZED VIEW mv AS SELECT id FROM t;',
    check: (p) => expect(sqlOf(p)).toEqual(['REFRESH MATERIALIZED VIEW public.mv']),
  },
  {
    name: 'empty a materialized view',
    setup: T,
    from: 'CREATE MATERIALIZED VIEW mv AS SELECT id FROM t;',
    to: 'CREATE MATERIALIZED VIEW mv AS SELECT id FROM t WITH NO DATA;',
  },
  {
    name: 'rename a materialized view and set a storage parameter',
    setup: T,
    from: 'CREATE MATERIALIZED VIEW mv AS SELECT id FROM t;',
    to: 'CREATE MATERIALIZED VIEW stats WITH (fillfactor = 70) AS SELECT id FROM t;',
    renames: [{ from: 'materializedView:public.mv', to: 'materializedView:public.stats' }],
  },
  {
    name: 'drop a materialized view',
    setup: T,
    from: 'CREATE MATERIALIZED VIEW mv AS SELECT id FROM t; CREATE INDEX mv_id ON mv (id);',
    to: '',
  },
  {
    name: 'a view over a function that is replaced',
    setup: T,
    from: `CREATE FUNCTION f(i integer) RETURNS integer LANGUAGE sql AS 'SELECT i + 1'; CREATE VIEW v AS SELECT f(id) AS n FROM t;`,
    to: `CREATE FUNCTION f(i integer) RETURNS integer LANGUAGE sql AS 'SELECT i + 2'; CREATE VIEW v AS SELECT f(id) AS n FROM t;`,
    check: (p) => expect(p.statements.filter((s) => s.sql.includes('VIEW'))).toEqual([]),
  },
]

const sequences: Scenario[] = [
  { name: 'create a sequence', from: '', to: 'CREATE SEQUENCE s;' },
  {
    name: 'create a sequence with every option',
    from: '',
    to: 'CREATE SEQUENCE s AS smallint INCREMENT BY -2 MINVALUE -100 MAXVALUE 100 START WITH 50 CACHE 10 CYCLE;',
  },
  { name: 'create an unlogged sequence', from: '', to: 'CREATE UNLOGGED SEQUENCE s;' },
  { name: 'create a sequence owned by a column', setup: T, from: '', to: 'CREATE SEQUENCE s OWNED BY t.id;' },
  {
    name: 'change increment, bounds, cache and cycle',
    from: 'CREATE SEQUENCE s;',
    to: 'CREATE SEQUENCE s INCREMENT BY 5 MINVALUE 1 MAXVALUE 1000000 CACHE 20 CYCLE;',
  },
  {
    name: 'change the type of a sequence',
    from: 'CREATE SEQUENCE s AS integer;',
    to: 'CREATE SEQUENCE s AS bigint;',
  },
  {
    name: 'change the start of a sequence',
    from: 'CREATE SEQUENCE s;',
    to: 'CREATE SEQUENCE s START WITH 1000;',
  },
  {
    name: 'raise the minimum past the start',
    from: 'CREATE SEQUENCE s;',
    to: 'CREATE SEQUENCE s MINVALUE 500 START WITH 500;',
  },
  {
    name: 'a sequence becomes owned by a column',
    setup: T,
    from: 'CREATE SEQUENCE s;',
    to: 'CREATE SEQUENCE s OWNED BY t.qty;',
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER SEQUENCE public.s OWNED BY public.t.qty']),
  },
  {
    name: 'a sequence stops being owned',
    setup: T,
    from: 'CREATE SEQUENCE s OWNED BY t.qty;',
    to: 'CREATE SEQUENCE s;',
  },
  { name: 'logged to unlogged sequence', from: 'CREATE SEQUENCE s;', to: 'CREATE UNLOGGED SEQUENCE s;' },
  {
    name: 'rename a sequence a default uses',
    from: `CREATE SEQUENCE s; CREATE TABLE t (id bigint DEFAULT nextval('s'));`,
    to: `CREATE SEQUENCE counter; CREATE TABLE t (id bigint DEFAULT nextval('counter'));`,
    renames: [{ from: 'sequence:public.s', to: 'sequence:public.counter' }],
    check: (p) => expect(p.statements).toHaveLength(1),
  },
  {
    name: 'move a sequence, change its owner and comment',
    setup: 'CREATE SCHEMA app;',
    from: 'CREATE SEQUENCE s;',
    to: `CREATE SEQUENCE app.s; ALTER SEQUENCE app.s OWNER TO bma_test; COMMENT ON SEQUENCE app.s IS 'ids';`,
    renames: [{ from: 'sequence:public.s', to: 'sequence:app.s' }],
  },
  { name: 'drop a sequence', from: 'CREATE SEQUENCE s;', to: '' },
  {
    name: 'a table with a serial column',
    from: '',
    to: 'CREATE TABLE t (id bigserial PRIMARY KEY, x text);',
  },
]

const functions: Scenario[] = [
  {
    name: 'create a function',
    from: '',
    to: `CREATE FUNCTION add(a integer, b integer) RETURNS integer LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS 'SELECT a + b';`,
  },
  {
    name: 'create a function with every attribute',
    from: '',
    to: `CREATE FUNCTION f(a integer DEFAULT 1, VARIADIC rest text[] DEFAULT '{}') RETURNS SETOF text LANGUAGE plpgsql STABLE SECURITY DEFINER LEAKPROOF COST 50 ROWS 10 SET search_path = pg_catalog SET work_mem = '8MB' AS $$ BEGIN RETURN; END $$; COMMENT ON FUNCTION f(integer, text[]) IS 'f';`,
  },
  {
    name: 'create a function with OUT parameters and one returning a table',
    from: '',
    to: `CREATE FUNCTION o(IN a integer, OUT b integer, OUT c text) LANGUAGE sql AS 'SELECT a, a::text'; CREATE FUNCTION tf(n integer) RETURNS TABLE (i integer, s text) LANGUAGE sql AS 'SELECT g, g::text FROM generate_series(1, n) g';`,
  },
  {
    name: 'create a function with a standard SQL body over a new table',
    from: '',
    to: `${T} CREATE FUNCTION total() RETURNS bigint LANGUAGE sql BEGIN ATOMIC SELECT sum(qty) FROM t; END;`,
  },
  {
    name: 'create a procedure',
    from: '',
    to: 'CREATE PROCEDURE p(IN a integer, INOUT b integer) LANGUAGE plpgsql AS $$ BEGIN b := a + 1; END $$;',
  },
  {
    name: 'replace the body of a function',
    from: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a + 1';`,
    to: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a + 2';`,
    check: (p) => expect(sqlOf(p).at(-1)).toMatch(/^CREATE OR REPLACE FUNCTION public\.f/),
  },
  {
    name: 'change volatility, strictness and security',
    from: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a + 1';`,
    to: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql IMMUTABLE STRICT SECURITY DEFINER AS 'SELECT a + 1';`,
    check: (p) => expect(p.statements.some((s) => s.sql.startsWith('DROP'))).toBe(false),
  },
  {
    name: 'change parallel safety, cost, rows and settings',
    from: `CREATE FUNCTION f(a integer) RETURNS SETOF integer LANGUAGE sql AS 'SELECT a';`,
    to: `CREATE FUNCTION f(a integer) RETURNS SETOF integer LANGUAGE sql PARALLEL RESTRICTED COST 5 ROWS 3 SET search_path = public AS 'SELECT a';`,
  },
  {
    name: 'change the language of a function',
    from: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a';`,
    to: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE plpgsql AS 'BEGIN RETURN a; END';`,
  },
  {
    name: 'add a default to an argument (replaced in place)',
    from: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a';`,
    to: `CREATE FUNCTION f(a integer DEFAULT 7) RETURNS integer LANGUAGE sql AS 'SELECT a';`,
    check: (p) => expect(p.statements.some((s) => s.sql.startsWith('DROP'))).toBe(false),
  },
  {
    name: 'take a default away (dropped and created again)',
    from: `CREATE FUNCTION f(a integer DEFAULT 7) RETURNS integer LANGUAGE sql AS 'SELECT a';`,
    to: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a';`,
    check: (p) => expect(sqlOf(p)).toContain('DROP FUNCTION public.f(a integer)'),
  },
  {
    name: 'change the result type (dropped and created again)',
    from: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a';`,
    to: `CREATE FUNCTION f(a integer) RETURNS bigint LANGUAGE sql AS 'SELECT a::bigint';`,
    check: (p) => expect(sqlOf(p)).toContain('DROP FUNCTION public.f(a integer)'),
  },
  {
    name: 'change the result type of a function a view uses',
    setup: T,
    from: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a'; CREATE VIEW v AS SELECT f(id) AS n FROM t;`,
    to: `CREATE FUNCTION f(a integer) RETURNS bigint LANGUAGE sql AS 'SELECT a::bigint'; CREATE VIEW v AS SELECT f(id) AS n FROM t;`,
  },
  {
    name: 'rename an argument (dropped and created again)',
    from: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT $1';`,
    to: `CREATE FUNCTION f(b integer) RETURNS integer LANGUAGE sql AS 'SELECT $1';`,
  },
  {
    name: 'change the argument types: another function',
    from: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a';`,
    to: `CREATE FUNCTION f(a bigint) RETURNS integer LANGUAGE sql AS 'SELECT a::integer';`,
    check: (p) => expect(sqlOf(p)).toContain('DROP FUNCTION public.f(a integer)'),
  },
  {
    name: 'an overload is added',
    from: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a';`,
    to: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a'; CREATE FUNCTION f(a text) RETURNS text LANGUAGE sql AS 'SELECT a';`,
  },
  {
    name: 'replace a procedure',
    from: `CREATE PROCEDURE p(a integer) LANGUAGE plpgsql AS 'BEGIN NULL; END';`,
    to: `CREATE PROCEDURE p(a integer) LANGUAGE plpgsql SECURITY DEFINER AS 'BEGIN RAISE NOTICE ''x''; END';`,
  },
  {
    name: 'rename a function a trigger uses',
    setup: T,
    from: `${TF} CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION touch();`,
    to: `CREATE FUNCTION stamp() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'; CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION stamp();`,
    renames: [{ from: 'function:public.touch()', to: 'function:public.stamp()' }],
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER FUNCTION public.touch() RENAME TO stamp']),
  },
  {
    name: 'move a function, change its owner',
    setup: 'CREATE SCHEMA app;',
    from: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a';`,
    to: `CREATE FUNCTION app.f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a'; ALTER FUNCTION app.f(integer) OWNER TO bma_test;`,
    renames: [{ from: 'function:public.f(a integer)', to: 'function:app.f(a integer)' }],
  },
  {
    name: 'drop a function and a procedure',
    from: `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a'; CREATE PROCEDURE p() LANGUAGE sql AS '';`,
    to: '',
  },
  {
    name: 'an aggregate: create, change, drop',
    from: `CREATE AGGREGATE s1(integer) (SFUNC = int4pl, STYPE = integer, INITCOND = '0'); CREATE AGGREGATE s2(integer) (SFUNC = int4pl, STYPE = integer);`,
    to: `CREATE AGGREGATE s1(integer) (SFUNC = int4pl, STYPE = integer, INITCOND = '10'); CREATE AGGREGATE s3(integer) (SFUNC = int4mul, STYPE = integer, INITCOND = '1');`,
  },
  {
    name: 'a function used by a column default is replaced',
    from: `CREATE FUNCTION d() RETURNS integer LANGUAGE sql AS 'SELECT 1'; CREATE TABLE t (n integer DEFAULT d());`,
    to: `CREATE FUNCTION d() RETURNS integer LANGUAGE sql AS 'SELECT 2'; CREATE TABLE t (n integer DEFAULT d());`,
  },
  {
    name: 'a new function used by a new default and a new check',
    from: 'CREATE TABLE t (n integer);',
    to: `CREATE FUNCTION d() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1'; CREATE TABLE t (n integer DEFAULT d(), CONSTRAINT ok CHECK (n >= d()));`,
  },
]

describe('views and materialized views', () => scenarios(views))
describe('sequences', () => scenarios(sequences))
describe('functions and procedures', () => scenarios(functions))
