import { afterAll, describe, expect } from 'vitest'
import { dropCreatedDatabases } from '../../../tests/pg/support/database.ts'
import { type Scenario, scenarios, sqlOf } from './support.ts'

afterAll(dropCreatedDatabases)

const T = 'CREATE TABLE t (id integer NOT NULL, name text, qty integer, lo integer, hi integer);'
const P = 'CREATE TABLE p (id integer PRIMARY KEY, code text NOT NULL);'
const has = (text: string) => (p: { statements: Array<{ sql: string }> }) =>
  expect(p.statements.map((s) => s.sql).join('\n')).toContain(text)

const constraints: Scenario[] = [
  {
    name: 'add a primary key',
    from: T,
    to: `${T} ALTER TABLE t ADD PRIMARY KEY (id);`,
    check: (p) => expect(p.statements.at(-1)?.safety).toEqual(['long-lock']),
  },
  {
    name: 'add a primary key on a nullable column',
    from: 'CREATE TABLE t (id integer, x text);',
    to: 'CREATE TABLE t (id integer, x text); ALTER TABLE t ADD CONSTRAINT t_pk PRIMARY KEY (id);',
  },
  {
    name: 'add a primary key from an index built concurrently',
    from: T,
    to: `${T} ALTER TABLE t ADD PRIMARY KEY (id);`,
    options: { lowLock: true },
    rows: 'INSERT INTO t (id) VALUES (1), (2);',
    check: (p) => {
      has('CREATE UNIQUE INDEX CONCURRENTLY t_pkey ON public.t (id)')(p)
      has('USING INDEX t_pkey')(p)
      expect(p.statements.some((s) => s.safety.includes('long-lock'))).toBe(false)
    },
  },
  {
    name: 'add a composite primary key with INCLUDE',
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT pk PRIMARY KEY (id, lo) INCLUDE (name);`,
  },
  { name: 'drop a primary key', from: `${T} ALTER TABLE t ADD PRIMARY KEY (id);`, to: T },
  {
    name: 'change the columns of a primary key',
    from: `${T} ALTER TABLE t ADD CONSTRAINT pk PRIMARY KEY (id);`,
    to: 'CREATE TABLE t (id integer NOT NULL, name text, qty integer, lo integer NOT NULL, hi integer); ALTER TABLE t ADD CONSTRAINT pk PRIMARY KEY (id, lo);',
  },
  {
    name: 'change a primary key other tables point to',
    from: `${P} CREATE TABLE c (p integer REFERENCES p);`,
    to: 'CREATE TABLE p (id integer, code text NOT NULL); ALTER TABLE p ADD CONSTRAINT p_pkey PRIMARY KEY (id) INCLUDE (code); CREATE TABLE c (p integer REFERENCES p);',
    check: (p) => expect(sqlOf(p).filter((s) => s.includes('c_p_fkey'))).toHaveLength(2),
  },
  {
    name: 'add a unique constraint',
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT t_name_key UNIQUE (name);`,
  },
  {
    name: 'add a unique constraint from an index built concurrently',
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT t_name_key UNIQUE (name);`,
    options: { lowLock: true },
    check: has('CONCURRENTLY'),
  },
  {
    name: 'add a unique constraint NULLS NOT DISTINCT',
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT u UNIQUE NULLS NOT DISTINCT (name, qty);`,
  },
  {
    name: 'add a deferrable unique constraint',
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT u UNIQUE (name) DEFERRABLE INITIALLY DEFERRED;`,
  },
  { name: 'drop a unique constraint', from: `${T} ALTER TABLE t ADD CONSTRAINT u UNIQUE (name);`, to: T },
  {
    name: 'add a check constraint',
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT ordered CHECK (lo < hi);`,
    check: (p) => expect(p.statements[0]?.safety).toEqual(['long-lock']),
  },
  {
    name: 'add a check constraint NOT VALID then VALIDATE',
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT ordered CHECK (lo < hi);`,
    options: { lowLock: true },
    check: (p) =>
      expect(sqlOf(p)).toEqual([
        'ALTER TABLE public.t ADD CONSTRAINT ordered CHECK ((lo < hi)) NOT VALID',
        'ALTER TABLE public.t VALIDATE CONSTRAINT ordered',
      ]),
  },
  {
    name: 'add a check constraint that stays NOT VALID',
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT ordered CHECK (lo < hi) NOT VALID;`,
  },
  {
    name: 'validate a check constraint',
    from: `${T} ALTER TABLE t ADD CONSTRAINT ordered CHECK (lo < hi) NOT VALID;`,
    to: `${T} ALTER TABLE t ADD CONSTRAINT ordered CHECK (lo < hi);`,
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER TABLE public.t VALIDATE CONSTRAINT ordered']),
  },
  {
    name: 'add a check constraint NO INHERIT',
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT pos CHECK (qty > 0) NO INHERIT;`,
  },
  {
    name: 'change a check constraint',
    from: `${T} ALTER TABLE t ADD CONSTRAINT pos CHECK (qty > 0);`,
    to: `${T} ALTER TABLE t ADD CONSTRAINT pos CHECK (qty >= 0);`,
  },
  { name: 'drop a check constraint', from: `${T} ALTER TABLE t ADD CONSTRAINT pos CHECK (qty > 0);`, to: T },
  {
    name: 'rename a check constraint',
    from: `${T} ALTER TABLE t ADD CONSTRAINT pos CHECK (qty > 0);`,
    to: `${T} ALTER TABLE t ADD CONSTRAINT positive CHECK (qty > 0);`,
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER TABLE public.t RENAME CONSTRAINT pos TO positive']),
  },
  {
    name: 'a check constraint on a parent reaches the children',
    from: 'CREATE TABLE base (n integer); CREATE TABLE kid () INHERITS (base);',
    to: 'CREATE TABLE base (n integer, CONSTRAINT pos CHECK (n > 0)); CREATE TABLE kid () INHERITS (base);',
  },
  {
    name: 'add a foreign key',
    setup: P,
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id);`,
    check: (p) => expect(p.statements[0]?.safety).toEqual(['long-lock']),
  },
  {
    name: 'add a foreign key NOT VALID then VALIDATE',
    setup: P,
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id);`,
    options: { lowLock: true },
    check: (p) => {
      expect(p.statements.map((s) => s.safety)).toEqual([['metadata'], ['scan']])
      has('NOT VALID')(p)
    },
  },
  {
    name: 'add a foreign key with actions and MATCH FULL',
    setup: P,
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id) MATCH FULL ON UPDATE CASCADE ON DELETE SET NULL;`,
  },
  {
    name: 'add a foreign key that stays NOT VALID',
    setup: P,
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id) NOT VALID;`,
  },
  {
    name: 'validate a foreign key',
    setup: P,
    from: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id) NOT VALID;`,
    to: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id);`,
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER TABLE public.t VALIDATE CONSTRAINT t_p']),
  },
  {
    name: 'make a foreign key deferrable',
    setup: P,
    from: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id);`,
    to: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id) DEFERRABLE INITIALLY DEFERRED;`,
    check: (p) =>
      expect(sqlOf(p)).toEqual(['ALTER TABLE public.t ALTER CONSTRAINT t_p DEFERRABLE INITIALLY DEFERRED']),
  },
  {
    name: 'make a foreign key not deferrable again',
    setup: P,
    from: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id) DEFERRABLE;`,
    to: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id);`,
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER TABLE public.t ALTER CONSTRAINT t_p NOT DEFERRABLE']),
  },
  {
    name: 'change the action of a foreign key',
    setup: P,
    from: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id);`,
    to: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id) ON DELETE CASCADE;`,
  },
  {
    name: 'drop a foreign key',
    setup: P,
    from: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id);`,
    to: T,
  },
  {
    name: 'rename a foreign key',
    setup: P,
    from: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id);`,
    to: `${T} ALTER TABLE t ADD CONSTRAINT t_parent FOREIGN KEY (qty) REFERENCES p (id);`,
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER TABLE public.t RENAME CONSTRAINT t_p TO t_parent']),
  },
  {
    name: 'rename a primary key (its index follows)',
    from: `${T} ALTER TABLE t ADD CONSTRAINT pk PRIMARY KEY (id);`,
    to: `${T} ALTER TABLE t ADD CONSTRAINT t_primary PRIMARY KEY (id);`,
    check: (p) => expect(p.statements).toHaveLength(1),
  },
  {
    name: 'a self-referencing foreign key with its key',
    from: 'CREATE TABLE n (id integer, parent integer);',
    to: 'CREATE TABLE n (id integer PRIMARY KEY, parent integer REFERENCES n);',
  },
  {
    name: 'add an exclusion constraint',
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT no_overlap EXCLUDE USING gist (int4range(lo, hi) WITH &&) WHERE (qty > 0);`,
  },
  {
    name: 'drop an exclusion constraint',
    from: `${T} ALTER TABLE t ADD CONSTRAINT no_overlap EXCLUDE USING gist (int4range(lo, hi) WITH &&);`,
    to: T,
  },
  {
    name: 'a foreign key between two new tables',
    from: '',
    to: `${P} ${T} ALTER TABLE t ADD FOREIGN KEY (qty) REFERENCES p;`,
  },
  {
    name: 'a primary key on a partitioned table',
    from: 'CREATE TABLE m (id integer NOT NULL) PARTITION BY RANGE (id); CREATE TABLE m_1 PARTITION OF m FOR VALUES FROM (0) TO (10);',
    to: 'CREATE TABLE m (id integer NOT NULL) PARTITION BY RANGE (id); CREATE TABLE m_1 PARTITION OF m FOR VALUES FROM (0) TO (10); ALTER TABLE m ADD PRIMARY KEY (id);',
  },
  {
    name: 'a constraint comment',
    from: `${T} ALTER TABLE t ADD CONSTRAINT pos CHECK (qty > 0);`,
    to: `${T} ALTER TABLE t ADD CONSTRAINT pos CHECK (qty > 0); COMMENT ON CONSTRAINT pos ON t IS 'positive';`,
  },
  {
    name: 'a foreign key that is not enforced',
    min: 18,
    setup: P,
    from: T,
    to: `${T} ALTER TABLE t ADD CONSTRAINT t_p FOREIGN KEY (qty) REFERENCES p (id) NOT ENFORCED;`,
  },
  {
    name: 'a temporal primary key',
    min: 18,
    setup: 'CREATE EXTENSION btree_gist;',
    from: 'CREATE TABLE r (id integer NOT NULL, during daterange NOT NULL);',
    to: 'CREATE TABLE r (id integer NOT NULL, during daterange NOT NULL); ALTER TABLE r ADD CONSTRAINT r_pk PRIMARY KEY (id, during WITHOUT OVERLAPS);',
  },
]

const indexes: Scenario[] = [
  {
    name: 'create a btree index',
    from: T,
    to: `${T} CREATE INDEX t_name ON t (name);`,
    check: (p) => expect(p.statements[0]?.safety).toEqual(['long-lock']),
  },
  {
    name: 'create an index concurrently',
    from: T,
    to: `${T} CREATE INDEX t_name ON t (name);`,
    options: { concurrently: true },
    check: (p) => {
      expect(sqlOf(p)[0]).toContain('CREATE INDEX CONCURRENTLY t_name')
      expect(p.statements[0]?.safety).toContain('non-transactional')
    },
  },
  { name: 'create a unique index', from: T, to: `${T} CREATE UNIQUE INDEX t_name ON t (name);` },
  {
    name: 'create a unique index NULLS NOT DISTINCT',
    from: T,
    to: `${T} CREATE UNIQUE INDEX t_name ON t (name) NULLS NOT DISTINCT;`,
  },
  {
    name: 'create a multi-column index with order and nulls',
    from: T,
    to: `${T} CREATE INDEX t_multi ON t (name DESC NULLS LAST, qty ASC NULLS FIRST);`,
  },
  {
    name: 'create an expression index',
    from: T,
    to: `${T} CREATE INDEX t_lower ON t (lower(name), (qty + 1));`,
  },
  {
    name: 'create a partial index',
    from: T,
    to: `${T} CREATE INDEX t_open ON t (id) WHERE qty > 0 AND name IS NOT NULL;`,
  },
  {
    name: 'create a covering index',
    from: T,
    to: `${T} CREATE UNIQUE INDEX t_cover ON t (id) INCLUDE (name, qty);`,
  },
  {
    name: 'create an index with an operator class and collation',
    from: T,
    to: `${T} CREATE INDEX t_pattern ON t (name COLLATE "C" text_pattern_ops);`,
  },
  { name: 'create a hash index', from: T, to: `${T} CREATE INDEX t_hash ON t USING hash (name);` },
  {
    name: 'create a gin index',
    from: 'CREATE TABLE d (doc jsonb, tags text[]);',
    to: 'CREATE TABLE d (doc jsonb, tags text[]); CREATE INDEX d_doc ON d USING gin (doc jsonb_path_ops); CREATE INDEX d_tags ON d USING gin (tags) WITH (fastupdate = off);',
  },
  {
    name: 'create a gist index',
    from: 'CREATE TABLE g (r int4range, p point);',
    to: 'CREATE TABLE g (r int4range, p point); CREATE INDEX g_r ON g USING gist (r); CREATE INDEX g_p ON g USING gist (p) WITH (fillfactor = 80, buffering = on);',
  },
  {
    name: 'create an sp-gist index',
    from: 'CREATE TABLE g (p point, s text);',
    to: 'CREATE TABLE g (p point, s text); CREATE INDEX g_p ON g USING spgist (p); CREATE INDEX g_s ON g USING spgist (s);',
  },
  {
    name: 'create a brin index',
    from: T,
    to: `${T} CREATE INDEX t_brin ON t USING brin (id) WITH (pages_per_range = 16, autosummarize = on);`,
  },
  {
    name: 'create an index with opclass parameters',
    from: 'CREATE TABLE d (v tsvector);',
    to: 'CREATE TABLE d (v tsvector); CREATE INDEX d_v ON d USING gist (v tsvector_ops (siglen = 100));',
  },
  { name: 'drop an index', from: `${T} CREATE INDEX t_name ON t (name);`, to: T },
  {
    name: 'drop an index concurrently',
    from: `${T} CREATE INDEX t_name ON t (name);`,
    to: T,
    options: { concurrently: true },
    check: (p) => {
      expect(sqlOf(p)).toEqual(['DROP INDEX CONCURRENTLY public.t_name'])
      expect(p.statements[0]?.safety).toContain('non-transactional')
    },
  },
  {
    name: 'rename an index',
    from: `${T} CREATE INDEX t_name ON t (name);`,
    to: `${T} CREATE INDEX t_by_name ON t (name);`,
    renames: [{ from: 'index:public.t_name', to: 'index:public.t_by_name' }],
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER INDEX public.t_name RENAME TO t_by_name']),
  },
  {
    name: 'rename an index, planned without the server',
    pure: true,
    from: `${T} CREATE INDEX t_name ON t (name);`,
    to: `${T} CREATE INDEX t_by_name ON t (name);`,
    renames: [{ from: 'index:public.t_name', to: 'index:public.t_by_name' }],
    check: (p) => expect(p.statements).toHaveLength(1),
  },
  {
    name: 'change the columns of an index',
    from: `${T} CREATE INDEX t_ix ON t (name);`,
    to: `${T} CREATE INDEX t_ix ON t (name, qty);`,
  },
  {
    name: 'an index becomes unique',
    from: `${T} CREATE INDEX t_ix ON t (name);`,
    to: `${T} CREATE UNIQUE INDEX t_ix ON t (name);`,
  },
  {
    name: 'change the condition of a partial index, concurrently',
    from: `${T} CREATE INDEX t_ix ON t (name) WHERE qty > 0;`,
    to: `${T} CREATE INDEX t_ix ON t (name) WHERE qty > 10;`,
    options: { concurrently: true },
    check: (p) => expect(p.statements.every((s) => s.safety.includes('non-transactional'))).toBe(true),
  },
  {
    name: 'set a storage parameter of an index',
    from: `${T} CREATE INDEX t_ix ON t (name);`,
    to: `${T} CREATE INDEX t_ix ON t (name) WITH (fillfactor = 70);`,
    check: (p) => expect(sqlOf(p)).toEqual(["ALTER INDEX public.t_ix SET (fillfactor='70')"]),
  },
  {
    name: 'change and reset storage parameters of an index',
    from: `${T} CREATE INDEX t_ix ON t (name) WITH (fillfactor = 70, deduplicate_items = off);`,
    to: `${T} CREATE INDEX t_ix ON t (name) WITH (fillfactor = 90);`,
  },
  {
    name: 'an index on a partitioned table',
    from: 'CREATE TABLE m (id integer, v text) PARTITION BY RANGE (id); CREATE TABLE m_1 PARTITION OF m FOR VALUES FROM (0) TO (10); CREATE TABLE m_2 PARTITION OF m FOR VALUES FROM (10) TO (20);',
    to: 'CREATE TABLE m (id integer, v text) PARTITION BY RANGE (id); CREATE TABLE m_1 PARTITION OF m FOR VALUES FROM (0) TO (10); CREATE TABLE m_2 PARTITION OF m FOR VALUES FROM (10) TO (20); CREATE INDEX m_v ON m (v);',
  },
  {
    name: 'drop an index of a partitioned table',
    from: 'CREATE TABLE m (id integer, v text) PARTITION BY RANGE (id); CREATE TABLE m_1 PARTITION OF m FOR VALUES FROM (0) TO (10); CREATE INDEX m_v ON m (v);',
    to: 'CREATE TABLE m (id integer, v text) PARTITION BY RANGE (id); CREATE TABLE m_1 PARTITION OF m FOR VALUES FROM (0) TO (10);',
  },
  {
    name: 'an index on a materialized view',
    setup: `${T} CREATE MATERIALIZED VIEW mv AS SELECT id, name FROM t;`,
    from: '',
    to: 'CREATE UNIQUE INDEX mv_id ON mv (id);',
  },
  {
    name: 'an index comment',
    from: `${T} CREATE INDEX t_ix ON t (name);`,
    to: `${T} CREATE INDEX t_ix ON t (name); COMMENT ON INDEX t_ix IS 'by name';`,
  },
  {
    name: 'extended statistics: create, change, drop',
    from: `${T} CREATE STATISTICS s1 (dependencies) ON name, qty FROM t; CREATE STATISTICS s2 ON lo, hi FROM t;`,
    to: `${T} CREATE STATISTICS s1 (ndistinct) ON name, qty FROM t; CREATE STATISTICS s3 ON id, qty FROM t;`,
  },
]

describe('constraints', () => scenarios(constraints))
describe('indexes', () => scenarios(indexes))
