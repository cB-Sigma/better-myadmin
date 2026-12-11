import { describe, expect, it } from 'vitest'
import type { Column, DbObject, SequenceObject, Snapshot, TableObject, ViewObject } from '../src/model.ts'
import { script, scriptWithReport } from '../src/script.ts'

const column = (name: string, type: string, more: Partial<Column> = {}): Column => ({
  name,
  type,
  collation: null,
  notNull: false,
  notNullConstraint: null,
  defaultExpr: null,
  generated: '',
  identity: null,
  local: true,
  inherited: false,
  storage: null,
  compression: null,
  statistics: null,
  options: [],
  fdwOptions: [],
  acl: null,
  ...more,
})

const table = (
  key: string,
  name: string,
  columns: Column[],
  more: Partial<TableObject> = {},
): TableObject => ({
  key,
  kind: 'table',
  schema: 'app',
  name,
  owner: 'alice',
  acl: null,
  defaultAcl: [],
  comments: [],
  deps: [],
  relkind: 'r',
  unlogged: false,
  columns,
  checks: [],
  parents: [],
  isPartition: false,
  partitionBound: null,
  partitionKey: null,
  ofType: null,
  accessMethod: 'heap',
  options: [],
  toastOptions: [],
  rowSecurity: false,
  forceRowSecurity: false,
  replicaIdentity: 'd',
  server: null,
  foreignOptions: [],
  defaultDeps: [],
  checkDeps: [],
  ...more,
})

const sequence = (key: string, name: string, more: Partial<SequenceObject> = {}): SequenceObject => ({
  key,
  kind: 'sequence',
  schema: 'app',
  name,
  owner: 'alice',
  acl: null,
  defaultAcl: [],
  comments: [],
  deps: [],
  unlogged: false,
  ownedBy: null,
  type: 'bigint',
  start: '1',
  increment: '1',
  min: '1',
  max: '9223372036854775807',
  cache: '1',
  cycle: false,
  ...more,
})

const snapshot = (
  objects: DbObject[],
  scope: Snapshot['scope'] = 'database',
  versionNum = 170004,
): Snapshot => ({
  versionNum,
  database: 'd',
  scope,
  objects,
  skipped: [],
})

const PLAIN = { owner: false, privileges: false }

describe('script', () => {
  it('writes a table with what its columns carry, then owner, comment and grants', () => {
    const t = table(
      'pg_class:1',
      'Orders',
      [
        column('id', 'bigint', {
          notNull: true,
          identity: {
            generation: 'a',
            unlogged: false,
            sequenceSchema: 'app',
            sequenceName: 'Orders_id_seq',
            type: 'bigint',
            start: '1',
            increment: '1',
            min: '1',
            max: '9223372036854775807',
            cache: '1',
            cycle: false,
          },
        }),
        column('total', 'numeric(10,2)', {
          defaultExpr: '0',
          notNull: true,
          storage: 'MAIN',
          statistics: 500,
        }),
        column('double', 'numeric', { generated: 's', defaultExpr: '(total * (2)::numeric)' }),
        column('note', 'text', {
          collation: 'pg_catalog."C"',
          compression: 'lz4',
          options: ['n_distinct=-0.5'],
        }),
      ],
      {
        checks: [{ name: 'total_positive', def: 'CHECK ((total >= (0)::numeric))', local: true }],
        options: ['fillfactor=70'],
        toastOptions: ['autovacuum_enabled=false'],
        rowSecurity: true,
        replicaIdentity: 'f',
        comments: [
          { type: 'table', identity: 'app."Orders"', text: "it's orders" },
          { type: 'table column', identity: 'app."Orders".note', text: 'free text' },
        ],
        acl: [{ grantor: 'alice', grantee: 'bob', privilege: 'SELECT', grantable: false }],
      },
    )
    expect(script(snapshot([t], 'relation'))).toBe(
      [
        '-- Table app."Orders"',
        'CREATE TABLE app."Orders" (',
        '    id bigint GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME app."Orders_id_seq" START WITH 1 INCREMENT BY 1 NO MINVALUE NO MAXVALUE CACHE 1) NOT NULL,',
        '    total numeric(10,2) DEFAULT 0 NOT NULL,',
        '    double numeric GENERATED ALWAYS AS ((total * (2)::numeric)) STORED,',
        '    note text COLLATE pg_catalog."C" COMPRESSION lz4,',
        '    CONSTRAINT total_positive CHECK ((total >= (0)::numeric))',
        ')',
        "WITH (fillfactor='70', toast.autovacuum_enabled='false');",
        'ALTER TABLE ONLY app."Orders" ALTER COLUMN total SET STORAGE MAIN;',
        'ALTER TABLE ONLY app."Orders" ALTER COLUMN total SET STATISTICS 500;',
        'ALTER TABLE ONLY app."Orders" ALTER COLUMN note SET (n_distinct=\'-0.5\');',
        'ALTER TABLE ONLY app."Orders" REPLICA IDENTITY FULL;',
        'ALTER TABLE app."Orders" OWNER TO alice;',
        'ALTER TABLE app."Orders" ENABLE ROW LEVEL SECURITY;',
        "COMMENT ON TABLE app.\"Orders\" IS 'it''s orders';",
        'COMMENT ON COLUMN app."Orders".note IS \'free text\';',
        'GRANT SELECT ON TABLE app."Orders" TO bob;',
        '',
      ].join('\n'),
    )
  })

  it('leaves out owners, privileges and comments when asked', () => {
    const t = table('pg_class:1', 't', [column('a', 'integer')], {
      comments: [{ type: 'table', identity: 'app.t', text: 'x' }],
      acl: [{ grantor: 'alice', grantee: 'bob', privilege: 'SELECT', grantable: false }],
    })
    expect(script(snapshot([t], 'relation'), { ...PLAIN, comments: false })).toBe(
      '-- Table app.t\nCREATE TABLE app.t (\n    a integer\n);\n',
    )
  })

  it('writes sequence options only where they are not the defaults of the type and direction', () => {
    const down = sequence('pg_class:1', 'down', {
      type: 'smallint',
      increment: '-1',
      start: '-1',
      min: '-32768',
      max: '-1',
    })
    const odd = sequence('pg_class:2', 'odd', {
      type: 'integer',
      increment: '5',
      start: '10',
      min: '10',
      max: '99',
      cache: '20',
      cycle: true,
    })
    expect(script(snapshot([odd, down], 'relation'), PLAIN)).toBe(
      [
        '-- Sequence app.down',
        'CREATE SEQUENCE app.down\n    AS smallint\n    START WITH -1\n    INCREMENT BY -1\n    NO MINVALUE\n    NO MAXVALUE\n    CACHE 1;',
        '',
        '-- Sequence app.odd',
        'CREATE SEQUENCE app.odd\n    AS integer\n    START WITH 10\n    INCREMENT BY 5\n    MINVALUE 10\n    MAXVALUE 99\n    CACHE 20\n    CYCLE;',
        '',
      ].join('\n'),
    )
  })

  it('creates a serial sequence before its table and hands it over afterwards', () => {
    const seq = sequence('pg_class:2', 't_id_seq', {
      ownedBy: { schema: 'app', table: 't', column: 'id', tableKey: 'pg_class:1' },
    })
    const t = table(
      'pg_class:1',
      't',
      [column('id', 'bigint', { defaultExpr: "nextval('app.t_id_seq'::regclass)", notNull: true })],
      { defaultDeps: ['pg_class:2'] },
    )
    const sql = script(snapshot([t, seq]), PLAIN)
    const at = (s: string) => sql.indexOf(s)
    expect(at('CREATE SEQUENCE app.t_id_seq')).toBeGreaterThan(-1)
    expect(at('CREATE SEQUENCE app.t_id_seq')).toBeLessThan(at('CREATE TABLE app.t'))
    expect(at('CREATE TABLE app.t')).toBeLessThan(at('ALTER SEQUENCE app.t_id_seq OWNED BY app.t.id;'))
    expect(sql.startsWith('SET check_function_bodies = false;')).toBe(true)
  })

  it('creates a partition on its own, attaches it, then attaches its index to the partitioned one', () => {
    const parent = table('pg_class:1', 'p', [column('id', 'integer', { notNull: true })], {
      relkind: 'p',
      partitionKey: 'LIST (id)',
      accessMethod: null,
    })
    const child = table(
      'pg_class:2',
      'p1',
      [column('id', 'integer', { notNull: true, local: false, inherited: true })],
      {
        isPartition: true,
        partitionBound: 'FOR VALUES IN (1)',
        parents: [{ schema: 'app', name: 'p', key: 'pg_class:1' }],
      },
    )
    const key = (
      k: string,
      t: TableObject,
      name: string,
      parentIndex: { schema: string; name: string } | null,
    ): DbObject => ({
      key: k,
      kind: 'constraint',
      schema: 'app',
      name,
      comments: [],
      deps: [],
      variety: 'p',
      tableSchema: 'app',
      tableName: t.name,
      tableKey: t.key,
      tableIsPartitioned: t.relkind === 'p',
      def: 'PRIMARY KEY (id)',
      indexName: name,
      parentIndex,
      clustered: false,
      replicaIdentity: false,
    })
    const sql = script(
      snapshot([
        key('pg_constraint:4', child, 'p1_pkey', { schema: 'app', name: 'p_pkey' }),
        child,
        key('pg_constraint:3', parent, 'p_pkey', null),
        parent,
      ]),
      PLAIN,
    )
    const order = [
      'CREATE TABLE app.p (',
      'CREATE TABLE app.p1 (',
      'ALTER TABLE ONLY app.p ATTACH PARTITION app.p1 FOR VALUES IN (1);',
      'ADD CONSTRAINT p_pkey PRIMARY KEY (id);',
      'ADD CONSTRAINT p1_pkey PRIMARY KEY (id);',
      'ALTER INDEX app.p_pkey ATTACH PARTITION app.p1_pkey;',
    ].map((s) => sql.indexOf(s))
    expect(order.every((at) => at >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(sql).toContain('PARTITION BY LIST (id);')
  })

  it('writes the storage parameters of a key constraint’s index where the constraint takes them', () => {
    const t = table('pg_class:1', 't', [column('id', 'integer', { notNull: true })])
    const key = (
      n: number,
      name: string,
      variety: 'p' | 'u' | 'x',
      def: string,
      indexOptions?: string[],
    ): DbObject => ({
      key: `pg_constraint:${n}`,
      kind: 'constraint',
      schema: 'app',
      name,
      comments: [],
      deps: [],
      variety,
      tableSchema: 'app',
      tableName: 't',
      tableKey: t.key,
      tableIsPartitioned: false,
      def,
      indexName: name,
      ...(indexOptions !== undefined ? { indexOptions } : {}),
      parentIndex: null,
      clustered: false,
      replicaIdentity: false,
    })
    const sql = script(
      snapshot([
        t,
        key(2, 't_pkey', 'p', 'PRIMARY KEY (id) INCLUDE (id)', ['fillfactor=70']),
        key(3, 't_u', 'u', 'UNIQUE NULLS NOT DISTINCT (id) DEFERRABLE INITIALLY DEFERRED', [
          'fillfactor=60',
          'deduplicate_items=off',
        ]),
        key(4, 't_x', 'x', 'EXCLUDE USING gist (id WITH =) WHERE ((id > 0))', ['fillfactor=50']),
        key(5, 't_plain', 'u', 'UNIQUE (id)'),
      ]),
      PLAIN,
    )
    expect(sql).toContain("ADD CONSTRAINT t_pkey PRIMARY KEY (id) INCLUDE (id) WITH (fillfactor='70');")
    expect(sql).toContain(
      "ADD CONSTRAINT t_u UNIQUE NULLS NOT DISTINCT (id) WITH (fillfactor='60', deduplicate_items='off') DEFERRABLE INITIALLY DEFERRED;",
    )
    // the place of WITH in an exclusion constraint is before its predicate: set on the index instead
    expect(sql).toContain('ADD CONSTRAINT t_x EXCLUDE USING gist (id WITH =) WHERE ((id > 0));')
    expect(sql).toContain("ALTER INDEX app.t_x SET (fillfactor='50');")
    expect(sql).toContain('ADD CONSTRAINT t_plain UNIQUE (id);')
  })

  it('breaks a loop between a table default and a function, and between a view and a function', () => {
    const t = table('pg_class:1', 't', [column('a', 'text', { defaultExpr: 'app.f(NULL::app.t)' })], {
      defaultDeps: ['pg_proc:2'],
    })
    const f: DbObject = {
      key: 'pg_proc:2',
      kind: 'function',
      schema: 'app',
      name: 'f',
      comments: [],
      deps: ['pg_class:1'],
      variety: 'f',
      identityArguments: 'app.t',
      def: 'CREATE OR REPLACE FUNCTION app.f(app.t) …',
      aggregate: null,
    }
    const v: ViewObject = {
      key: 'pg_class:3',
      kind: 'view',
      schema: 'app',
      name: 'v',
      comments: [],
      deps: ['pg_proc:4'],
      def: ' SELECT 1 AS a\n  WHERE app.g(NULL::app.v)',
      options: [],
      accessMethod: null,
      populated: true,
      columns: [
        {
          name: 'a',
          type: 'integer',
          collation: null,
          defaultExpr: null,
          storage: null,
          compression: null,
          statistics: null,
          options: [],
        },
      ],
    }
    const g: DbObject = {
      ...f,
      key: 'pg_proc:4',
      name: 'g',
      deps: ['pg_class:3'],
      identityArguments: 'app.v',
      def: 'CREATE OR REPLACE FUNCTION app.g(app.v) …',
    }
    const { sql, warnings } = scriptWithReport(snapshot([t, f, v, g]), PLAIN)
    expect(warnings).toEqual([])
    const order = [
      'CREATE TABLE app.t (\n    a text\n);',
      'FUNCTION app.f(app.t) …;',
      'ALTER TABLE ONLY app.t ALTER COLUMN a SET DEFAULT app.f(NULL::app.t);',
      'CREATE VIEW app.v AS\nSELECT\n    NULL::integer AS a;',
      'FUNCTION app.g(app.v) …;',
      'CREATE OR REPLACE VIEW app.v AS\n SELECT 1 AS a',
    ].map((s) => sql.indexOf(s))
    expect(order.every((at) => at >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it('reports a loop it cannot break', () => {
    const a: DbObject = {
      key: 'pg_proc:1',
      kind: 'function',
      schema: 'app',
      name: 'a',
      comments: [],
      deps: ['pg_proc:2'],
      variety: 'f',
      identityArguments: '',
      def: 'CREATE FUNCTION app.a() …',
      aggregate: null,
    }
    const b: DbObject = {
      ...a,
      key: 'pg_proc:2',
      name: 'b',
      deps: ['pg_proc:1'],
      def: 'CREATE FUNCTION app.b() …',
    }
    const { sql, warnings } = scriptWithReport(snapshot([a, b]), PLAIN)
    expect(warnings).toHaveLength(1)
    expect(sql).toContain('-- Note: Function app.a() and Function app.b() need each other')
  })

  it('adds IF NOT EXISTS and the drops, last created first', () => {
    const t = table('pg_class:1', 't', [column('a', 'integer')])
    const index: DbObject = {
      key: 'pg_class:2',
      kind: 'index',
      schema: 'app',
      name: 't_a',
      comments: [],
      deps: [],
      tableSchema: 'app',
      tableName: 't',
      tableKey: 'pg_class:1',
      def: 'CREATE UNIQUE INDEX t_a ON app.t USING btree (a)',
      parentIndex: null,
      clustered: true,
      replicaIdentity: false,
    }
    const schema: DbObject = {
      key: 'pg_namespace:9',
      kind: 'schema',
      schema: null,
      name: 'app',
      owner: 'alice',
      acl: null,
      defaultAcl: [],
      comments: [],
      deps: [],
    }
    t.deps.push(schema.key)
    expect(script(snapshot([index, t, schema]), { ...PLAIN, ifNotExists: true, drop: true })).toBe(
      [
        'SET check_function_bodies = false;\nSET client_min_messages = warning;',
        '',
        'DROP INDEX IF EXISTS app.t_a;\nDROP TABLE IF EXISTS app.t;\nDROP SCHEMA IF EXISTS app;',
        '',
        '-- Schema app\nCREATE SCHEMA IF NOT EXISTS app;',
        '',
        '-- Table app.t\nCREATE TABLE IF NOT EXISTS app.t (\n    a integer\n);',
        '',
        'CREATE UNIQUE INDEX IF NOT EXISTS t_a ON app.t USING btree (a);\nALTER TABLE app.t CLUSTER ON t_a;',
        '',
      ].join('\n'),
    )
  })

  it('gives the same text whatever order the objects are read in', () => {
    const objects: DbObject[] = [
      table('pg_class:5', 'b', [column('x', 'integer')]),
      table('pg_class:9', 'a', [column('x', 'integer')]),
      sequence('pg_class:7', 's'),
    ]
    expect(script(snapshot(objects))).toBe(script(snapshot([...objects].reverse())))
  })

  it('names a not-null constraint (18+) unless the server would choose that very name', () => {
    const nn = (name: string) => ({
      notNull: true,
      notNullConstraint: { name, noInherit: false, local: true },
    })
    const t = table('pg_class:1', 't', [
      column('a', 'integer', nn('t_a_not_null')),
      column('b', 'integer', nn('must_have_b')),
    ])
    const sql = script(snapshot([t], 'database', 180000), PLAIN)
    expect(sql).toContain('    a integer NOT NULL,\n    b integer CONSTRAINT must_have_b NOT NULL\n')
    // one relation on its own: what else has the name cannot be known
    expect(script(snapshot([t], 'relation', 180000), PLAIN)).toContain(
      'a integer CONSTRAINT t_a_not_null NOT NULL',
    )
  })

  it('lists what it left out', () => {
    const s = snapshot([])
    s.skipped.push({ kind: 'subscription', identity: 'sub', reason: 'because' })
    expect(script(s)).toContain('-- Not included: subscription sub (because)')
  })
})
