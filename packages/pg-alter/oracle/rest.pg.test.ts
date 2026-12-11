import { afterAll, describe, expect } from 'vitest'
import { dropCreatedDatabases } from '../../../tests/pg/support/database.ts'
import { type Scenario, scenarios, sqlOf } from './support.ts'

afterAll(dropCreatedDatabases)

const T = 'CREATE TABLE t (id integer NOT NULL, name text, qty integer, owner name DEFAULT CURRENT_USER);'
const TF = `CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';`
const EF = `CREATE FUNCTION on_ddl() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN NULL; END';`

const triggers: Scenario[] = [
  {
    name: 'create a row trigger',
    setup: `${T} ${TF}`,
    from: '',
    to: 'CREATE TRIGGER tr BEFORE INSERT OR UPDATE ON t FOR EACH ROW EXECUTE FUNCTION touch();',
  },
  {
    name: 'create a trigger with a column list, a condition and arguments',
    setup: `${T} ${TF}`,
    from: '',
    to: `CREATE TRIGGER tr AFTER UPDATE OF qty, name ON t FOR EACH ROW WHEN (OLD.qty IS DISTINCT FROM NEW.qty) EXECUTE FUNCTION touch('a', 'b');`,
  },
  {
    name: 'create a statement trigger with transition tables',
    setup: `${T} ${TF}`,
    from: '',
    to: 'CREATE TRIGGER tr AFTER UPDATE ON t REFERENCING OLD TABLE AS o NEW TABLE AS n FOR EACH STATEMENT EXECUTE FUNCTION touch();',
  },
  {
    name: 'create a constraint trigger',
    setup: `${T} ${TF}`,
    from: '',
    to: 'CREATE CONSTRAINT TRIGGER tr AFTER INSERT ON t DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION touch();',
  },
  {
    name: 'create an INSTEAD OF trigger on a view',
    setup: `${T} ${TF} CREATE VIEW v AS SELECT id, name FROM t;`,
    from: '',
    to: 'CREATE TRIGGER tr INSTEAD OF INSERT ON v FOR EACH ROW EXECUTE FUNCTION touch();',
  },
  {
    name: 'create a trigger with its function',
    setup: T,
    from: '',
    to: `${TF} CREATE TRIGGER tr BEFORE DELETE ON t FOR EACH ROW EXECUTE FUNCTION touch(); COMMENT ON TRIGGER tr ON t IS 'guard';`,
  },
  {
    name: 'change the events of a trigger',
    setup: `${T} ${TF}`,
    from: 'CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION touch();',
    to: 'CREATE TRIGGER tr BEFORE INSERT OR DELETE ON t FOR EACH ROW EXECUTE FUNCTION touch();',
    check: (p) => expect(sqlOf(p)[0]).toBe('DROP TRIGGER tr ON public.t'),
  },
  {
    name: 'change the function of a trigger',
    setup: `${T} ${TF} CREATE FUNCTION other() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END';`,
    from: 'CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION touch();',
    to: 'CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION other();',
  },
  {
    name: 'disable a trigger',
    setup: `${T} ${TF}`,
    from: 'CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION touch();',
    to: 'CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION touch(); ALTER TABLE t DISABLE TRIGGER tr;',
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER TABLE public.t DISABLE TRIGGER tr']),
  },
  {
    name: 'a trigger that fires always, then on the replica only',
    setup: `${T} ${TF}`,
    from: 'CREATE TRIGGER a BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION touch(); CREATE TRIGGER b BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION touch(); ALTER TABLE t DISABLE TRIGGER b;',
    to: 'CREATE TRIGGER a BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION touch(); CREATE TRIGGER b BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION touch(); ALTER TABLE t ENABLE ALWAYS TRIGGER a; ALTER TABLE t ENABLE REPLICA TRIGGER b;',
  },
  {
    name: 'rename a trigger',
    setup: `${T} ${TF}`,
    from: 'CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION touch();',
    to: 'CREATE TRIGGER guard BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION touch();',
    renames: [{ from: 'trigger:public.t.tr', to: 'trigger:public.t.guard' }],
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER TRIGGER tr ON public.t RENAME TO guard']),
  },
  {
    name: 'drop a trigger and its function',
    setup: T,
    from: `${TF} CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION touch();`,
    to: '',
  },
  {
    name: 'a trigger on a partitioned table',
    setup: `${TF} CREATE TABLE m (id integer) PARTITION BY RANGE (id); CREATE TABLE m_1 PARTITION OF m FOR VALUES FROM (0) TO (10);`,
    from: '',
    to: 'CREATE TRIGGER tr AFTER INSERT ON m FOR EACH ROW EXECUTE FUNCTION touch();',
  },
  {
    name: 'create an event trigger',
    setup: EF,
    from: '',
    to: `CREATE EVENT TRIGGER et ON ddl_command_end WHEN TAG IN ('CREATE TABLE', 'DROP TABLE') EXECUTE FUNCTION on_ddl(); COMMENT ON EVENT TRIGGER et IS 'audit';`,
  },
  {
    name: 'change the tags of an event trigger',
    setup: EF,
    from: `CREATE EVENT TRIGGER et ON ddl_command_end WHEN TAG IN ('CREATE TABLE') EXECUTE FUNCTION on_ddl();`,
    to: `CREATE EVENT TRIGGER et ON ddl_command_end WHEN TAG IN ('CREATE TABLE', 'ALTER TABLE') EXECUTE FUNCTION on_ddl();`,
  },
  {
    name: 'disable an event trigger',
    setup: EF,
    from: 'CREATE EVENT TRIGGER et ON ddl_command_start EXECUTE FUNCTION on_ddl();',
    to: 'CREATE EVENT TRIGGER et ON ddl_command_start EXECUTE FUNCTION on_ddl(); ALTER EVENT TRIGGER et DISABLE;',
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER EVENT TRIGGER et DISABLE']),
  },
  {
    name: 'rename an event trigger and change its owner state',
    setup: EF,
    from: 'CREATE EVENT TRIGGER et ON ddl_command_start EXECUTE FUNCTION on_ddl();',
    to: 'CREATE EVENT TRIGGER audit ON ddl_command_start EXECUTE FUNCTION on_ddl(); ALTER EVENT TRIGGER audit ENABLE ALWAYS;',
    renames: [{ from: 'eventTrigger:.et', to: 'eventTrigger:.audit' }],
  },
  {
    name: 'drop an event trigger',
    setup: EF,
    from: 'CREATE EVENT TRIGGER et ON sql_drop EXECUTE FUNCTION on_ddl();',
    to: '',
  },
]

const policies: Scenario[] = [
  { name: 'create a policy', setup: T, from: '', to: 'CREATE POLICY own ON t USING (owner = CURRENT_USER);' },
  {
    name: 'create policies per command, with roles and a check',
    setup: T,
    from: '',
    to: `CREATE POLICY r ON t FOR SELECT TO bma_test, bma_plain USING (true); CREATE POLICY w ON t FOR INSERT TO bma_test WITH CHECK (qty > 0); CREATE POLICY u ON t FOR UPDATE USING (owner = CURRENT_USER) WITH CHECK (qty >= 0); CREATE POLICY d ON t FOR DELETE USING (false); COMMENT ON POLICY r ON t IS 'read';`,
  },
  {
    name: 'create a restrictive policy',
    setup: T,
    from: '',
    to: 'CREATE POLICY cap ON t AS RESTRICTIVE FOR ALL TO PUBLIC USING (qty < 1000);',
  },
  {
    name: 'change the expression of a policy',
    setup: T,
    from: 'CREATE POLICY own ON t USING (owner = CURRENT_USER);',
    to: 'CREATE POLICY own ON t USING (owner = CURRENT_USER OR qty = 0);',
    check: (p) => expect(sqlOf(p)[0]).toMatch(/^ALTER POLICY own ON public\.t USING/),
  },
  {
    name: 'change the roles and add a check to a policy',
    setup: T,
    from: 'CREATE POLICY own ON t USING (owner = CURRENT_USER);',
    to: 'CREATE POLICY own ON t TO bma_test USING (owner = CURRENT_USER) WITH CHECK (qty > 0);',
    check: (p) => expect(p.statements).toHaveLength(1),
  },
  {
    name: 'change the command of a policy (dropped and created again)',
    setup: T,
    from: 'CREATE POLICY own ON t FOR SELECT USING (true);',
    to: 'CREATE POLICY own ON t FOR UPDATE USING (true);',
    check: (p) => expect(sqlOf(p)[0]).toBe('DROP POLICY own ON public.t'),
  },
  {
    name: 'a permissive policy becomes restrictive',
    setup: T,
    from: 'CREATE POLICY own ON t USING (true);',
    to: 'CREATE POLICY own ON t AS RESTRICTIVE USING (true);',
  },
  {
    name: 'take the check away from a policy',
    setup: T,
    from: 'CREATE POLICY own ON t USING (true) WITH CHECK (qty > 0);',
    to: 'CREATE POLICY own ON t USING (true);',
  },
  {
    name: 'rename a policy',
    setup: T,
    from: 'CREATE POLICY own ON t USING (true);',
    to: 'CREATE POLICY mine ON t USING (true);',
    renames: [{ from: 'policy:public.t.own', to: 'policy:public.t.mine' }],
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER POLICY own ON public.t RENAME TO mine']),
  },
  { name: 'drop a policy', setup: T, from: 'CREATE POLICY own ON t USING (true);', to: '' },
  {
    name: 'row-level security with its policies at once',
    from: T,
    to: `${T} ALTER TABLE t ENABLE ROW LEVEL SECURITY; ALTER TABLE t FORCE ROW LEVEL SECURITY; CREATE POLICY own ON t USING (owner = CURRENT_USER);`,
  },
]

const rules: Scenario[] = [
  {
    name: 'create a rule',
    setup: `${T} CREATE TABLE log (id integer);`,
    from: '',
    to: 'CREATE RULE keep AS ON DELETE TO t DO ALSO INSERT INTO log VALUES (OLD.id);',
  },
  {
    name: 'create an INSTEAD NOTHING rule with a condition',
    setup: T,
    from: '',
    to: `CREATE RULE frozen AS ON UPDATE TO t WHERE OLD.qty < 0 DO INSTEAD NOTHING; COMMENT ON RULE frozen ON t IS 'no';`,
  },
  {
    name: 'create a rule on a view',
    setup: `${T} CREATE VIEW v AS SELECT id, name FROM t;`,
    from: '',
    to: 'CREATE RULE ins AS ON INSERT TO v DO INSTEAD INSERT INTO t (id, name) VALUES (NEW.id, NEW.name);',
  },
  {
    name: 'replace a rule',
    setup: `${T} CREATE TABLE log (id integer);`,
    from: 'CREATE RULE keep AS ON DELETE TO t DO ALSO INSERT INTO log VALUES (OLD.id);',
    to: 'CREATE RULE keep AS ON DELETE TO t WHERE OLD.qty > 0 DO ALSO INSERT INTO log VALUES (OLD.id);',
    check: (p) => expect(sqlOf(p)[0]).toMatch(/^CREATE OR REPLACE RULE keep/),
  },
  {
    name: 'disable a rule, and one that always applies',
    setup: T,
    from: 'CREATE RULE a AS ON UPDATE TO t DO INSTEAD NOTHING; CREATE RULE b AS ON DELETE TO t DO INSTEAD NOTHING;',
    to: 'CREATE RULE a AS ON UPDATE TO t DO INSTEAD NOTHING; CREATE RULE b AS ON DELETE TO t DO INSTEAD NOTHING; ALTER TABLE t DISABLE RULE a; ALTER TABLE t ENABLE ALWAYS RULE b;',
  },
  {
    name: 'rename a rule',
    setup: T,
    from: 'CREATE RULE a AS ON UPDATE TO t DO INSTEAD NOTHING;',
    to: 'CREATE RULE frozen AS ON UPDATE TO t DO INSTEAD NOTHING;',
    renames: [{ from: 'rule:public.t.a', to: 'rule:public.t.frozen' }],
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER RULE a ON public.t RENAME TO frozen']),
  },
  { name: 'drop a rule', setup: T, from: 'CREATE RULE a AS ON UPDATE TO t DO INSTEAD NOTHING;', to: '' },
]

const types: Scenario[] = [
  {
    name: 'create an enum, a domain, a composite and a range type',
    from: '',
    to: `CREATE TYPE mood AS ENUM ('sad', 'ok', 'happy'); CREATE DOMAIN qty AS integer DEFAULT 1 NOT NULL CONSTRAINT positive CHECK (VALUE > 0); CREATE TYPE pair AS (a integer, b text COLLATE "C"); CREATE TYPE span AS RANGE (subtype = numeric); COMMENT ON TYPE mood IS 'how'; COMMENT ON DOMAIN qty IS 'q';`,
  },
  {
    name: 'add a label at the end of an enum',
    from: `CREATE TYPE mood AS ENUM ('sad', 'ok'); CREATE TABLE t (m mood);`,
    to: `CREATE TYPE mood AS ENUM ('sad', 'ok', 'happy'); CREATE TABLE t (m mood);`,
    check: (p) => expect(sqlOf(p)).toEqual([`ALTER TYPE public.mood ADD VALUE 'happy' AFTER 'ok'`]),
  },
  {
    name: 'add labels at the start and in the middle of an enum',
    from: `CREATE TYPE mood AS ENUM ('sad', 'happy'); CREATE TABLE t (m mood);`,
    to: `CREATE TYPE mood AS ENUM ('awful', 'sad', 'meh', 'ok', 'happy', 'great'); CREATE TABLE t (m mood);`,
    rows: `INSERT INTO t VALUES ('sad'), ('happy');`,
    keeps: [`SELECT string_agg(m::text, ',' ORDER BY m) FROM t`, 'sad,happy'],
  },
  {
    name: 'rename a label of an enum',
    from: `CREATE TYPE mood AS ENUM ('sad', 'ok'); CREATE TABLE t (m mood);`,
    to: `CREATE TYPE mood AS ENUM ('sad', 'fine'); CREATE TABLE t (m mood);`,
    rows: `INSERT INTO t VALUES ('ok');`,
    keeps: ['SELECT m FROM t', 'fine'],
    check: (p) => expect(sqlOf(p)).toEqual([`ALTER TYPE public.mood RENAME VALUE 'ok' TO 'fine'`]),
  },
  {
    name: 'removing a label of an enum in use is refused',
    from: `CREATE TYPE mood AS ENUM ('sad', 'ok', 'happy'); CREATE TABLE t (m mood);`,
    to: `CREATE TYPE mood AS ENUM ('sad', 'happy'); CREATE TABLE t (m mood);`,
    refused: ['cannot remove a label', `'ok'`],
  },
  {
    name: 'removing a label of an enum nothing stores: created again with its function',
    from: `CREATE TYPE mood AS ENUM ('sad', 'ok', 'happy'); CREATE FUNCTION best() RETURNS mood LANGUAGE sql AS $$ SELECT 'happy'::mood $$;`,
    to: `CREATE TYPE mood AS ENUM ('sad', 'happy'); CREATE FUNCTION best() RETURNS mood LANGUAGE sql AS $$ SELECT 'happy'::mood $$;`,
  },
  {
    name: 'reordering the labels of an enum in use is refused',
    from: `CREATE TYPE mood AS ENUM ('sad', 'ok', 'happy'); CREATE TABLE t (m mood);`,
    to: `CREATE TYPE mood AS ENUM ('ok', 'sad', 'happy'); CREATE TABLE t (m mood);`,
    refused: ['cannot change the order'],
  },
  {
    name: 'rename an enum a column is of',
    from: `CREATE TYPE mood AS ENUM ('sad', 'ok'); CREATE TABLE t (m mood DEFAULT 'ok');`,
    to: `CREATE TYPE feeling AS ENUM ('sad', 'ok'); CREATE TABLE t (m feeling DEFAULT 'ok');`,
    renames: [{ from: 'type:public.mood', to: 'type:public.feeling' }],
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER TYPE public.mood RENAME TO feeling']),
  },
  {
    name: 'move a type to another schema and change its owner',
    setup: 'CREATE SCHEMA app;',
    from: `CREATE TYPE mood AS ENUM ('sad', 'ok');`,
    to: `CREATE TYPE app.mood AS ENUM ('sad', 'ok'); ALTER TYPE app.mood OWNER TO bma_test;`,
    renames: [{ from: 'type:public.mood', to: 'type:app.mood' }],
  },
  {
    name: 'domain: set and drop the default',
    from: 'CREATE DOMAIN a AS integer; CREATE DOMAIN b AS integer DEFAULT 5;',
    to: 'CREATE DOMAIN a AS integer DEFAULT 1; CREATE DOMAIN b AS integer;',
  },
  {
    name: 'domain: set and drop NOT NULL',
    from: 'CREATE DOMAIN a AS integer; CREATE DOMAIN b AS integer NOT NULL;',
    to: 'CREATE DOMAIN a AS integer NOT NULL; CREATE DOMAIN b AS integer;',
  },
  {
    name: 'domain: add, change and drop constraints',
    from: 'CREATE DOMAIN d AS integer CONSTRAINT lo CHECK (VALUE > 0) CONSTRAINT hi CHECK (VALUE < 100); CREATE TABLE t (v d);',
    to: 'CREATE DOMAIN d AS integer CONSTRAINT lo CHECK (VALUE >= 0) CONSTRAINT even CHECK (VALUE % 2 = 0); CREATE TABLE t (v d);',
  },
  {
    name: 'domain: a constraint NOT VALID, then validated',
    from: 'CREATE DOMAIN d AS integer; ALTER DOMAIN d ADD CONSTRAINT pos CHECK (VALUE > 0) NOT VALID; CREATE DOMAIN e AS integer;',
    to: 'CREATE DOMAIN d AS integer CONSTRAINT pos CHECK (VALUE > 0); CREATE DOMAIN e AS integer; ALTER DOMAIN e ADD CONSTRAINT pos2 CHECK (VALUE > 0) NOT VALID;',
    check: (p) => expect(sqlOf(p)).toContain('ALTER DOMAIN public.d VALIDATE CONSTRAINT pos'),
  },
  {
    name: 'domain: rename a constraint',
    from: 'CREATE DOMAIN d AS integer CONSTRAINT lo CHECK (VALUE > 0);',
    to: 'CREATE DOMAIN d AS integer CONSTRAINT positive CHECK (VALUE > 0);',
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER DOMAIN public.d RENAME CONSTRAINT lo TO positive']),
  },
  {
    name: 'domain: constraints without the long lock',
    from: 'CREATE DOMAIN d AS integer;',
    to: 'CREATE DOMAIN d AS integer CONSTRAINT pos CHECK (VALUE > 0);',
    options: { lowLock: true },
    check: (p) => expect(p.statements.map((s) => s.safety)).toEqual([['metadata'], ['scan']]),
  },
  {
    name: 'domain: the base type of a domain in use cannot change',
    from: 'CREATE DOMAIN d AS integer; CREATE TABLE t (v d);',
    to: 'CREATE DOMAIN d AS bigint; CREATE TABLE t (v d);',
    refused: ['the type a domain is over cannot be changed'],
  },
  {
    name: 'rename a domain',
    from: 'CREATE DOMAIN d AS integer;',
    to: 'CREATE DOMAIN amount AS integer;',
    renames: [{ from: 'type:public.d', to: 'type:public.amount' }],
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER DOMAIN public.d RENAME TO amount']),
  },
  {
    name: 'composite: add, drop and retype attributes',
    from: 'CREATE TYPE pair AS (a integer, b text, c date);',
    to: 'CREATE TYPE pair AS (a bigint, c date, d numeric(8,2));',
  },
  {
    name: 'composite: rename an attribute',
    from: 'CREATE TYPE pair AS (a integer, b text);',
    to: 'CREATE TYPE pair AS (a integer, label text);',
    columnRenames: [['public.pair', 'b', 'label']],
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER TYPE public.pair RENAME ATTRIBUTE b TO label']),
  },
  {
    name: 'a range type nothing uses is created again',
    from: 'CREATE TYPE span AS RANGE (subtype = integer);',
    to: 'CREATE TYPE span AS RANGE (subtype = bigint);',
  },
  {
    name: 'a range type in use cannot change',
    from: 'CREATE TYPE span AS RANGE (subtype = numeric); CREATE TABLE t (s span);',
    to: 'CREATE TYPE span AS RANGE (subtype = float8); CREATE TABLE t (s span);',
    refused: ['range or base type cannot be altered'],
  },
  {
    name: 'drop types',
    from: `CREATE TYPE mood AS ENUM ('a'); CREATE DOMAIN d AS integer; CREATE TYPE pair AS (a integer); CREATE TYPE span AS RANGE (subtype = date);`,
    to: '',
  },
  {
    name: 'drop a type together with the column of that type',
    from: `CREATE TYPE mood AS ENUM ('a'); CREATE TABLE t (id integer, m mood);`,
    to: 'CREATE TABLE t (id integer);',
  },
  {
    name: 'change a column from one enum to a new one, dropping the old',
    from: `CREATE TYPE mood AS ENUM ('sad', 'ok', 'happy'); CREATE TABLE t (m mood);`,
    to: `CREATE TYPE mood2 AS ENUM ('sad', 'happy'); CREATE TABLE t (m mood2);`,
    using: { 'public.t.m': 'm::text::mood2' },
    rows: `INSERT INTO t VALUES ('sad');`,
    keeps: ['SELECT m FROM t', 'sad'],
  },
]

const schemas: Scenario[] = [
  {
    name: 'create a schema with an owner and a comment',
    from: '',
    to: `CREATE SCHEMA app AUTHORIZATION bma_test; COMMENT ON SCHEMA app IS 'the app';`,
  },
  {
    name: 'rename a schema with what is in it',
    from: `CREATE SCHEMA app; CREATE TABLE app.t (id integer PRIMARY KEY, x text); CREATE INDEX t_x ON app.t (x); CREATE VIEW app.v AS SELECT id FROM app.t; COMMENT ON TABLE app.t IS 'c';`,
    to: `CREATE SCHEMA core; CREATE TABLE core.t (id integer PRIMARY KEY, x text); CREATE INDEX t_x ON core.t (x); CREATE VIEW core.v AS SELECT id FROM core.t; COMMENT ON TABLE core.t IS 'c';`,
    renames: [{ from: 'schema:.app', to: 'schema:.core' }],
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER SCHEMA app RENAME TO core']),
  },
  {
    name: 'change the owner and comment of a schema',
    from: `CREATE SCHEMA app; COMMENT ON SCHEMA app IS 'old';`,
    to: `CREATE SCHEMA app AUTHORIZATION bma_test; COMMENT ON SCHEMA app IS 'new';`,
  },
  {
    name: 'drop a schema with what is in it',
    from: `CREATE SCHEMA app; CREATE TABLE app.t (id integer PRIMARY KEY); CREATE VIEW app.v AS SELECT id FROM app.t; CREATE SEQUENCE app.s; CREATE FUNCTION app.f() RETURNS integer LANGUAGE sql AS 'SELECT 1'; CREATE TYPE app.e AS ENUM ('a');`,
    to: '',
    check: (p) => expect(sqlOf(p).at(-1)).toBe('DROP SCHEMA app'),
  },
  {
    name: 'default privileges of a schema: grant',
    setup: 'CREATE SCHEMA app;',
    from: '',
    to: 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA app GRANT SELECT ON TABLES TO bma_plain; ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA app GRANT USAGE ON SEQUENCES TO bma_plain;',
  },
  {
    name: 'default privileges of a schema: change and revoke',
    setup: 'CREATE SCHEMA app;',
    from: 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA app GRANT SELECT, INSERT ON TABLES TO bma_plain; ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA app GRANT EXECUTE ON FUNCTIONS TO bma_test;',
    to: 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA app GRANT SELECT, UPDATE ON TABLES TO bma_plain;',
  },
  {
    name: 'default privileges for the whole database',
    from: '',
    to: 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC; ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT USAGE ON TYPES TO bma_plain;',
  },
  {
    name: 'comments on every kind are set and removed',
    setup: `${T} CREATE VIEW v AS SELECT id FROM t; CREATE SEQUENCE s; CREATE INDEX t_ix ON t (id); ${TF} CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION touch(); CREATE POLICY pol ON t USING (true); CREATE TYPE e AS ENUM ('a');`,
    from: `COMMENT ON VIEW v IS 'old'; COMMENT ON SEQUENCE s IS 'old'; COMMENT ON TYPE e IS 'old';`,
    to: `COMMENT ON VIEW v IS 'new'; COMMENT ON INDEX t_ix IS 'i'; COMMENT ON FUNCTION touch() IS 'f'; COMMENT ON TRIGGER tr ON t IS 't'; COMMENT ON POLICY pol ON t IS 'p'; COMMENT ON COLUMN v.id IS 'vc';`,
  },
  {
    name: 'an extension is created and dropped',
    from: 'CREATE EXTENSION citext;',
    to: 'CREATE EXTENSION pg_trgm;',
  },
  {
    name: 'a small application schema, built from nothing',
    from: '',
    to: `CREATE SCHEMA shop;
      CREATE TYPE shop.status AS ENUM ('new', 'paid', 'sent');
      CREATE TABLE shop.customer (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text NOT NULL UNIQUE);
      CREATE TABLE shop.orders (id bigserial PRIMARY KEY, customer bigint NOT NULL REFERENCES shop.customer ON DELETE CASCADE, status shop.status NOT NULL DEFAULT 'new', total numeric(12,2) CHECK (total >= 0), at timestamptz NOT NULL DEFAULT now());
      CREATE INDEX orders_open ON shop.orders (customer) WHERE status <> 'sent';
      CREATE VIEW shop.open_orders AS SELECT o.id, c.email FROM shop.orders o JOIN shop.customer c ON c.id = o.customer WHERE o.status <> 'sent';
      CREATE FUNCTION shop.touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN NEW.at := now(); RETURN NEW; END';
      CREATE TRIGGER touch BEFORE UPDATE ON shop.orders FOR EACH ROW EXECUTE FUNCTION shop.touch();
      ALTER TABLE shop.orders ENABLE ROW LEVEL SECURITY;
      CREATE POLICY everyone ON shop.orders FOR SELECT USING (true);`,
  },
  {
    name: 'a small application schema, changed in many places at once',
    from: `CREATE SCHEMA shop;
      CREATE TYPE shop.status AS ENUM ('new', 'paid');
      CREATE TABLE shop.customer (id bigint PRIMARY KEY, email varchar(100));
      CREATE TABLE shop.orders (id bigint PRIMARY KEY, customer bigint, status shop.status, total integer, legacy text);
      CREATE INDEX orders_customer ON shop.orders (customer);
      CREATE VIEW shop.totals AS SELECT customer, sum(total) AS total FROM shop.orders GROUP BY customer;`,
    to: `CREATE SCHEMA shop;
      CREATE TYPE shop.status AS ENUM ('new', 'paid', 'sent');
      CREATE TABLE shop.customer (id bigint PRIMARY KEY, email text NOT NULL, CONSTRAINT customer_email_key UNIQUE (email));
      CREATE TABLE shop.orders (id bigint PRIMARY KEY, customer bigint NOT NULL, status shop.status DEFAULT 'new', total numeric(12,2), at timestamptz DEFAULT now(), CONSTRAINT orders_customer_fkey FOREIGN KEY (customer) REFERENCES shop.customer (id));
      CREATE INDEX orders_customer ON shop.orders (customer, status);
      CREATE VIEW shop.totals AS SELECT customer, sum(total) AS total FROM shop.orders GROUP BY customer;
      CREATE SEQUENCE shop.ticket;`,
  },
]

describe('triggers and event triggers', () => scenarios(triggers))
describe('row-level security policies', () => scenarios(policies))
describe('rules', () => scenarios(rules))
describe('types', () => scenarios(types))
describe('schemas, default privileges, comments', () => scenarios(schemas))
