import {
  type BrowsePage,
  type Cell,
  type ChangeSet,
  type Filter,
  type ObjectRef,
  type RecordId,
  ref,
} from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { decodeId } from '../../src/server/identity.ts'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import type { PgSession } from '../../src/server/session.ts'
import {
  PLAIN,
  admin,
  collect,
  dbScope,
  dropDatabase,
  freshDatabase,
  named,
  request,
  rowsOf,
  sql,
} from './support.ts'

const DB = named('data')
const WEIRD_SCHEMA = 'we"ird sch'
const WEIRD_TABLE = 'sel"ect; DROP TABLE x; --'
const engine = createPostgresqlEngine()
const { connector, data } = engine
const tbl = (name: string, kind = 'table', schema = 'd'): ObjectRef =>
  ref(1, ['database', DB], ['schema', schema], [kind, name])
const pageOf = (limit = 100, offset = 0) => ({ offset, limit })
const browse = async (
  container: ObjectRef,
  opts: {
    filter?: Filter | null
    sort?: { field: string[]; dir: 'asc' | 'desc' }[]
    limit?: number
    offset?: number
    projection?: string[][]
    truncate?: number
  } = {},
) =>
  data.browse(s, {
    container,
    filter: opts.filter ?? null,
    sort: opts.sort ?? [],
    page: pageOf(opts.limit, opts.offset),
    ...(opts.projection ? { projection: opts.projection } : {}),
    ...(opts.truncate !== undefined ? { truncate: opts.truncate } : {}),
  })
const firstCol = (p: BrowsePage) => p.records.map((r) => (r.values as Cell[])[0])
const set = (field: string, value: Cell, extra: { fn?: string; useDefault?: boolean } = {}) => ({
  field: [field],
  value,
  ...extra,
})
/** Reads with the superuser, around the engine: what is really in the table. */
async function truth(text: string): Promise<Cell[][]> {
  const su = await connector.open(request(dbScope(DB)))
  try {
    return rowsOf(await collect(su.execute(sql(text))))
  } finally {
    su.release()
  }
}

/** One value of every type the test server has, as the server prints it. */
const EVERY: [column: string, type: string, value: string][] = [
  ['c_int2', 'smallint', '-32768'],
  ['c_int8', 'bigint', '9223372036854775807'],
  ['c_num', 'numeric', '123456789012345678901234567890.123456789000'],
  ['c_num_s', 'numeric(12,3)', '-0.500'],
  ['c_nan', 'numeric', 'NaN'],
  ['c_real', 'real', '1.1'],
  ['c_double', 'double precision', '0.1'],
  ['c_inf', 'double precision', '-Infinity'],
  ['c_money', 'money', '$1,234.56'],
  ['c_bool', 'boolean', 't'],
  ['c_char', 'character(5)', 'ab   '],
  ['c_varchar', 'character varying(20)', 'it\'s "q" \\ ünï'],
  ['c_text', 'text', 'line one\nline two\ttab'],
  ['c_name', 'name', 'a_name'],
  ['c_bytea', 'bytea', '\\x00ff10'],
  ['c_date', 'date', '0044-03-15 BC'],
  ['c_time', 'time without time zone', '23:59:59.999999'],
  ['c_timetz', 'time with time zone', '12:00:00+05:30'],
  ['c_ts', 'timestamp without time zone', 'infinity'],
  ['c_tstz', 'timestamp with time zone', '2024-02-29 12:00:00.123456+00'],
  ['c_interval', 'interval', '1 year 2 mons 3 days 04:05:06.789'],
  ['c_json', 'json', '{"a": 1,  "a": 2, "big": 12345678901234567890.5}'],
  ['c_jsonb', 'jsonb', '{"a": [1, 2], "b": 12345678901234567890.5}'],
  ['c_uuid', 'uuid', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'],
  ['c_xml', 'xml', '<a b="1">x</a>'],
  ['c_inet', 'inet', '192.168.1.5/24'],
  ['c_cidr', 'cidr', '10.0.0.0/8'],
  ['c_mac', 'macaddr', '08:00:2b:01:02:03'],
  ['c_bit', 'bit(4)', '1010'],
  ['c_varbit', 'bit varying', '101'],
  ['c_point', 'point', '(1,2)'],
  ['c_box', 'box', '(3,4),(1,2)'],
  ['c_tsvector', 'tsvector', "'cat':1 'fat':2"],
  ['c_range', 'int4range', '[1,10)'],
  ['c_multirange', 'int4multirange', '{[1,3),[5,8)}'],
  ['c_int_arr', 'integer[]', '{1,2,NULL}'],
  ['c_text_arr', 'text[]', '{"a b",c,"d\\"e",NULL}'],
  ['c_enum', 'd.mood', 'ok'],
  ['c_domain', 'd.posint', '5'],
  ['c_comp', 'd.pair', '(1,"x y")'],
  ['c_oid', 'oid', '4294967295'],
  ['c_lsn', 'pg_lsn', '16/B374D848'],
]

let s: Session

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    DB,
    `CREATE SCHEMA d; CREATE SCHEMA "we""ird sch";
     CREATE TYPE d.mood AS ENUM ('sad', 'ok', 'happy');
     CREATE DOMAIN d.posint AS integer CHECK (VALUE > 0);
     CREATE TYPE d.pair AS (a int, b text);
     CREATE TABLE d.every (id int PRIMARY KEY, ${EVERY.map(([c, t]) => `${c} ${t}`).join(', ')});
     CREATE TABLE d.people (
       id int PRIMARY KEY, name text NOT NULL, age int, born date, active boolean, tags text[], doc jsonb,
       note json, pic bytea, spot point, mood d.mood, code char(3));
     INSERT INTO d.people VALUES
       (1, 'Ann', 31, '1993-05-01', true, '{red,blue}', '{"k": 1, "nested": {"x": true}}', '{"n": 1}', '\\x0102', '(1,1)', 'ok', 'AB '),
       (2, 'bob', 25, '1999-12-31', false, '{green}', '{"k": 2}', '{"n": 2}', '\\xff', '(2,2)', 'sad', 'CD '),
       (3, 'Carla_50%', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
       (4, 'dave', 40, '1984-01-15', true, '{blue,green}', '{"k": 4, "extra": null}', '{"n": 4}', '\\x0102', '(1,1)', 'happy', 'AB '),
       (5, 'Eve', 25, '1999-06-30', false, '{}', '[]', '[]', '\\x', '(0,0)', 'ok', 'EF ');
     CREATE TABLE d.composite (a int, b text, c text, PRIMARY KEY (a, b));
     INSERT INTO d.composite VALUES (1, 'x', 'one-x'), (1, 'y', 'one-y'), (2, 'x', 'two-x');
     CREATE TABLE d.uniq (maybe int UNIQUE, wide_a int NOT NULL, wide_b int NOT NULL, code text NOT NULL, v text,
                          UNIQUE (wide_a, wide_b), UNIQUE (code));
     CREATE UNIQUE INDEX uniq_partial ON d.uniq (v) WHERE v IS NOT NULL;
     INSERT INTO d.uniq VALUES (NULL, 1, 1, 'c1', 'first'), (NULL, 1, 2, 'c2', 'second');
     CREATE TABLE d.keyless (n int, label text);
     INSERT INTO d.keyless VALUES (1, 'same'), (1, 'same'), (2, 'other'), (NULL, NULL);
     CREATE TABLE d.events (at date NOT NULL, kind text) PARTITION BY RANGE (at);
     CREATE TABLE d.events_2023 PARTITION OF d.events FOR VALUES FROM ('2023-01-01') TO ('2024-01-01');
     CREATE TABLE d.events_2024 PARTITION OF d.events FOR VALUES FROM ('2024-01-01') TO ('2025-01-01');
     INSERT INTO d.events VALUES ('2023-06-01', 'old'), ('2024-06-01', 'new'), ('2024-06-01', 'new');
     CREATE TABLE d.parted_pk (region text, id int, v text, PRIMARY KEY (region, id)) PARTITION BY LIST (region);
     CREATE TABLE d.parted_pk_eu PARTITION OF d.parted_pk FOR VALUES IN ('eu');
     CREATE TABLE d.parted_pk_us PARTITION OF d.parted_pk FOR VALUES IN ('us');
     INSERT INTO d.parted_pk VALUES ('eu', 1, 'a'), ('us', 1, 'b');
     CREATE TABLE d.defaults (
       id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, seq int GENERATED BY DEFAULT AS IDENTITY,
       label text NOT NULL DEFAULT 'unnamed', made timestamptz NOT NULL DEFAULT now(), opt text, req text NOT NULL DEFAULT 'r',
       twice int GENERATED ALWAYS AS (seq * 2) STORED, digest text, uid uuid);
     CREATE VIEW d.people_names AS SELECT id, name FROM d.people;
     CREATE VIEW d.age_groups AS SELECT age, count(*) AS n FROM d.people GROUP BY age;
     CREATE MATERIALIZED VIEW d.people_mat AS SELECT id, name FROM d.people;
     CREATE TABLE d.long (id int PRIMARY KEY, body text, blob bytea, arr int[], short text);
     INSERT INTO d.long VALUES (1, repeat('ü', 5000), decode(repeat('ab', 4000), 'hex'), array(SELECT generate_series(1, 2000)), 'tiny'),
                               (2, 'exactly ten', '\\x0102030405', '{1}', NULL);
     CREATE TABLE d.big AS SELECT g AS id, (g % 7) AS bucket FROM generate_series(1, 120000) g;
     ALTER TABLE d.big ADD PRIMARY KEY (id);
     ANALYZE d.big;
     CREATE TABLE d.readonly (id int PRIMARY KEY, v text);
     INSERT INTO d.readonly VALUES (1, 'look');
     CREATE TABLE "we""ird sch"."sel""ect; DROP TABLE x; --" ("col one" int PRIMARY KEY, "Ünï ""q""" text, "$1" text, "select" text, "_r" text);
     INSERT INTO "we""ird sch"."sel""ect; DROP TABLE x; --" VALUES (1, 'a', 'b', 'c', 'd'), (2, 'e', 'f', 'g', 'h');
     GRANT USAGE ON SCHEMA d, "we""ird sch" TO ${PLAIN.user};
     GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA d, "we""ird sch" TO ${PLAIN.user};
     REVOKE INSERT, UPDATE, DELETE ON d.readonly FROM ${PLAIN.user};`,
  )
  s = await connector.open(request(dbScope(DB), { creds: PLAIN }))
})
afterAll(async () => {
  s.release()
  await connector.closeAll()
  await dropDatabase(DB)
})

describe('every type', () => {
  it('writes each value as text and reads the same text back', async () => {
    const res = await data.apply(s, {
      container: tbl('every'),
      changes: [
        {
          op: 'insert',
          values: [
            set('id', '1'),
            ...EVERY.map(([c, , v]) => (c === 'c_bytea' ? set(c, { b64: 'AP8Q', bytes: 3 }) : set(c, v))),
          ],
        },
        { op: 'insert', values: [set('id', '2')] },
      ],
    })
    expect(res.results.map((r) => r.error)).toEqual([undefined, undefined])
    expect(res.atomicity).toBe('all')
    const page = await browse(tbl('every'))
    expect(page.columns?.map((c) => c.nativeType)).toEqual(['integer', ...EVERY.map(([, t]) => t)])
    expect(page.records[0]?.values).toEqual([
      '1',
      ...EVERY.map(([c, , v]) => (c === 'c_bytea' ? { b64: 'AP8Q', bytes: 3 } : v)),
    ])
    expect(page.records[1]?.values).toEqual(['2', ...EVERY.map(() => null)])
    for (const c of page.columns ?? []) expect(c.source).toEqual({ container: tbl('every'), field: c.name })
  })

  it('updates each value and reads it back', async () => {
    const [first] = (await browse(tbl('every'))).records
    const changed: Record<string, string> = {
      c_int8: '-9223372036854775808',
      c_num: '0.000000000000000000001',
      c_double: '1e+308',
      c_date: 'infinity',
      c_tstz: '1999-12-31 23:59:59.999999+00',
      c_interval: '-1 days +02:03:00',
      c_json: '[1,   2]',
      c_jsonb: '{"z": null}',
      c_int_arr: '{{1,2},{3,4}}',
      c_text_arr: '{}',
      c_enum: 'happy',
      c_comp: '(,)',
      c_range: 'empty',
      c_bytea: '\\x',
      c_text: '',
    }
    const res = await data.apply(s, {
      container: tbl('every'),
      changes: [
        { op: 'update', id: first?.id as RecordId, set: Object.entries(changed).map(([c, v]) => set(c, v)) },
      ],
    })
    expect(res.results[0]).toEqual({ affected: 1, id: first?.id })
    const row = await data.get(s, tbl('every'), first?.id as RecordId)
    const names = ['id', ...EVERY.map(([c]) => c)]
    for (const [c, v] of Object.entries(changed)) {
      expect((row?.values as Cell[])[names.indexOf(c)], c).toEqual(
        c === 'c_bytea' ? { b64: '', bytes: 0 } : v,
      )
    }
  })

  it('reports a value the type does not accept, and changes nothing', async () => {
    const [first] = (await browse(tbl('every'))).records
    for (const [c, v, state] of [
      ['c_int2', '40000', '22003'],
      ['c_date', '2024-02-30', '22008'],
      ['c_enum', 'furious', '22P02'],
      ['c_domain', '-1', '23514'],
      ['c_varchar', 'x'.repeat(21), '22001'],
      ['c_jsonb', '{oops', '22P02'],
    ] as const) {
      const res = await data.apply(s, {
        container: tbl('every'),
        changes: [{ op: 'update', id: first?.id as RecordId, set: [set(c, v)] }],
      })
      expect(res.results[0]?.error?.sqlState, c).toBe(state)
      expect(res.results[0]?.affected).toBe(0)
    }
    expect((s as PgSession).txStatus).toBe('I')
  })
})

describe('browse', () => {
  it('returns a page with column metadata, identities and the total when the page ends the result', async () => {
    const page = await browse(tbl('people'))
    expect(page.columns?.map((c) => [c.name, c.rep, c.nullable])).toEqual([
      ['id', 'integer', false],
      ['name', 'text', false],
      ['age', 'integer', true],
      ['born', 'date', true],
      ['active', 'boolean', true],
      ['tags', 'array', true],
      ['doc', 'json', true],
      ['note', 'json', true],
      ['pic', 'bytes', true],
      ['spot', 'opaque', true],
      ['mood', 'enum', true],
      ['code', 'text', true],
    ])
    expect(firstCol(page)).toEqual(['1', '2', '3', '4', '5'])
    expect(page.records[0]?.values).toEqual([
      '1',
      'Ann',
      '31',
      '1993-05-01',
      't',
      '{red,blue}',
      '{"k": 1, "nested": {"x": true}}',
      '{"n": 1}',
      { b64: 'AQI=', bytes: 2 },
      '(1,1)',
      'ok',
      'AB ',
    ])
    expect(page.count).toEqual({ value: 5, quality: 'exact' })
    expect(page.next).toBeNull()
    expect(page.records.every((r) => typeof r.id === 'string')).toBe(true)
    expect(new Set(page.records.map((r) => r.id)).size).toBe(5)
    expect(decodeId(page.records[0]?.id as string)).toEqual({ kind: 'key', values: ['1'] })
  })

  it('sorts and pages by offset', async () => {
    const sort = [
      { field: ['age'], dir: 'desc' as const },
      { field: ['name'], dir: 'asc' as const },
    ]
    // NULL sorts first descending, and names compare by the database's collation, as the server orders
    expect(firstCol(await browse(tbl('people'), { sort }))).toEqual(['3', '4', '1', '2', '5'])
    const a = await browse(tbl('people'), { sort, limit: 2 })
    const b = await browse(tbl('people'), { sort, limit: 2, offset: 2 })
    const c = await browse(tbl('people'), { sort, limit: 2, offset: 4 })
    expect([...firstCol(a), ...firstCol(b), ...firstCol(c)]).toEqual(['3', '4', '1', '2', '5'])
    expect(a.count).toBeNull()
    expect(c.count).toEqual({ value: 5, quality: 'exact' })
    expect((await browse(tbl('people'), { limit: 2, offset: 50 })).count).toBeNull()
    // a type without an ordering sorts by its text
    expect(
      firstCol(await browse(tbl('people'), { sort: [{ field: ['spot'], dir: 'desc' }], limit: 2 })),
    ).toEqual(['3', '2'])
  })

  it('projects columns in the order asked for', async () => {
    const page = await browse(tbl('people'), { projection: [['name'], ['id']], limit: 2 })
    expect(page.columns?.map((c) => c.name)).toEqual(['name', 'id'])
    expect(page.records.map((r) => r.values)).toEqual([
      ['Ann', '1'],
      ['bob', '2'],
    ])
    expect(decodeId(page.records[1]?.id as string)).toEqual({ kind: 'key', values: ['2'] })
    await expect(browse(tbl('people'), { projection: [['nope']] })).rejects.toThrow(/no column "nope"/)
  })

  it('refuses cursor paging and a relation that is not there', async () => {
    await expect(
      data.browse(s, { container: tbl('people'), filter: null, sort: [], page: { after: null, limit: 5 } }),
    ).rejects.toThrow(/offset/)
    const e = await browse(tbl('nope')).then(
      () => null,
      (err) => connector.normaliseError(err),
    )
    expect(e).toMatchObject({ kind: 'not-found' })
  })

  const cases: [string, Filter, string[]][] = [
    ['eq', { field: ['age'], op: 'eq', value: '25' }, ['2', '5']],
    ['ne', { field: ['age'], op: 'ne', value: '25' }, ['1', '4']],
    ['lt', { field: ['age'], op: 'lt', value: '31' }, ['2', '5']],
    ['le', { field: ['age'], op: 'le', value: '31' }, ['1', '2', '5']],
    ['gt', { field: ['born'], op: 'gt', value: '1999-06-30' }, ['2']],
    ['ge', { field: ['born'], op: 'ge', value: '1999-06-30' }, ['2', '5']],
    ['between', { field: ['age'], op: 'between', values: ['26', '40'] }, ['1', '4']],
    ['notBetween', { field: ['age'], op: 'notBetween', values: ['26', '40'] }, ['2', '5']],
    ['in', { field: ['id'], op: 'in', values: ['1', '3', '99'] }, ['1', '3']],
    ['notIn', { field: ['name'], op: 'notIn', values: ['Ann', 'bob'] }, ['3', '4', '5']],
    ['isNull', { field: ['age'], op: 'isNull' }, ['3']],
    ['isNotNull', { field: ['doc'], op: 'isNotNull' }, ['1', '2', '4', '5']],
    ['isTrue', { field: ['active'], op: 'isTrue' }, ['1', '4']],
    ['isFalse', { field: ['active'], op: 'isFalse' }, ['2', '5']],
    ['like', { field: ['name'], op: 'like', value: '%a%' }, ['3', '4']],
    ['notLike', { field: ['name'], op: 'notLike', value: '%a%' }, ['1', '2', '5']],
    ['ilike', { field: ['name'], op: 'ilike', value: 'a%' }, ['1']],
    ['notIlike', { field: ['name'], op: 'notIlike', value: '%E' }, ['1', '2', '3']],
    ['contains is literal and ignores case', { field: ['name'], op: 'contains', value: 'A_50%' }, ['3']],
    ['contains does not treat % as a wildcard', { field: ['name'], op: 'contains', value: '%' }, ['3']],
    ['startsWith', { field: ['name'], op: 'startsWith', value: 'E' }, ['5']],
    ['endsWith', { field: ['name'], op: 'endsWith', value: 'E' }, ['4', '5']],
    ['regex', { field: ['name'], op: 'regex', value: '^[A-Z]' }, ['1', '3', '5']],
    ['iregex', { field: ['name'], op: 'iregex', value: '^[a-b]' }, ['1', '2']],
    ['arrayContains', { field: ['tags'], op: 'arrayContains', value: '{blue}' }, ['1', '4']],
    ['arrayOverlaps', { field: ['tags'], op: 'arrayOverlaps', value: '{green,red}' }, ['1', '2', '4']],
    ['anyEq', { field: ['tags'], op: 'anyEq', value: 'green' }, ['2', '4']],
    ['array eq', { field: ['tags'], op: 'eq', value: '{}' }, ['5']],
    ['jsonContains', { field: ['doc'], op: 'jsonContains', value: '{"nested": {"x": true}}' }, ['1']],
    ['hasKey', { field: ['doc'], op: 'hasKey', value: 'extra' }, ['4']],
    ['jsonb eq', { field: ['doc'], op: 'eq', value: '{"k":2}' }, ['2']],
    ['json eq, as text', { field: ['note'], op: 'eq', value: '{"n": 2}' }, ['2']],
    ['json contains', { field: ['note'], op: 'contains', value: '"N": 4' }, ['4']],
    ['bytea eq', { field: ['pic'], op: 'eq', value: { b64: 'AQI=', bytes: 2 } }, ['1', '4']],
    ['point eq, as text', { field: ['spot'], op: 'eq', value: '(1,1)' }, ['1', '4']],
    ['enum eq', { field: ['mood'], op: 'eq', value: 'ok' }, ['1', '5']],
    ['enum order', { field: ['mood'], op: 'gt', value: 'sad' }, ['1', '4', '5']],
    ['char pads', { field: ['code'], op: 'eq', value: 'AB' }, ['1', '4']],
    [
      'and',
      {
        and: [
          { field: ['age'], op: 'eq', value: '25' },
          { field: ['active'], op: 'isFalse' },
          { field: ['name'], op: 'like', value: 'E%' },
        ],
      },
      ['5'],
    ],
    [
      'or',
      {
        or: [
          { field: ['id'], op: 'eq', value: '1' },
          { field: ['id'], op: 'eq', value: '5' },
        ],
      },
      ['1', '5'],
    ],
    ['not', { not: { field: ['age'], op: 'eq', value: '25' } }, ['1', '4']],
    [
      'nested',
      {
        and: [
          {
            or: [
              { field: ['age'], op: 'lt', value: '30' },
              { field: ['age'], op: 'isNull' },
            ],
          },
          { not: { field: ['name'], op: 'eq', value: 'bob' } },
        ],
      },
      ['3', '5'],
    ],
    ['empty and', { and: [] }, ['1', '2', '3', '4', '5']],
    ['empty or', { or: [] }, []],
    ['raw', { raw: sql(`age > 30 OR name = 'bob' -- trailing comment`) }, ['1', '2', '4']],
    [
      'raw with others',
      { and: [{ raw: sql('age IS NOT NULL') }, { field: ['id'], op: 'gt', value: '3' }] },
      ['4', '5'],
    ],
    ['a value that looks like SQL', { field: ['name'], op: 'eq', value: `' OR 1=1 --` }, []],
  ]
  for (const [name, filter, expected] of cases) {
    it(`filters: ${name}`, async () => {
      expect(firstCol(await browse(tbl('people'), { filter }))).toEqual(expected)
      expect(await data.count(s, { container: tbl('people'), filter })).toEqual({
        value: expected.length,
        quality: 'exact',
      })
    })
  }

  it('refuses a filter that does not fit', async () => {
    const bad: [Filter, RegExp][] = [
      [{ field: ['nope'], op: 'eq', value: '1' }, /no column "nope"/],
      [{ field: ['a', 'b'], op: 'eq', value: '1' }, /no column/],
      [{ field: ['age'], op: 'sounds like', value: '1' }, /Unknown filter operator/],
      [{ field: ['age'], op: 'eq' }, /needs a value/],
      [{ field: ['age'], op: 'eq', value: null }, /needs a value/],
      [{ field: ['age'], op: 'in', values: [] }, /needs a list/],
      [{ field: ['age'], op: 'in', values: ['1', null] }, /IS NULL/],
      [{ field: ['age'], op: 'between', values: ['1'] }, /two values/],
      // an operator is one the type of the column declares (types/describe)
      [{ field: ['spot'], op: 'lt', value: '(0,0)' }, /does not apply to the type/],
      [{ field: ['age'], op: 'anyEq', value: '1' }, /does not apply to the type/],
      [{ field: ['age'], op: 'like', value: '2%' }, /does not apply to the type/],
      [{ field: ['doc'], op: 'gt', value: '1' }, /does not apply to the type/],
      [{ field: ['age'], op: 'eq', value: { list: ['1'] } }, /must be text/],
      [{ raw: { language: 'sql:mysql', text: '1' } }, /sql:postgresql/],
      [{ raw: sql('age = $2', ['1']) }, /uses \$2, and has 1 parameter/],
      [{ raw: sql("name = 'unclosed") }, /unclosed/],
    ]
    for (const [filter, message] of bad)
      await expect(browse(tbl('people'), { filter }), JSON.stringify(filter)).rejects.toThrow(message)
  })

  it('reports a value or raw text the server rejects, and runs one statement only', async () => {
    const fail = async (filter: Filter) =>
      connector.normaliseError(
        await browse(tbl('people'), { filter }).then(
          () => null,
          (e) => e,
        ),
      )
    expect(await fail({ field: ['age'], op: 'eq', value: 'abc' })).toMatchObject({ sqlState: '22P02' })
    expect(await fail({ raw: sql('nope = 1') })).toMatchObject({ kind: 'not-found', sqlState: '42703' })
    expect(await fail({ raw: sql('true); DELETE FROM d.people; SELECT (true') })).toMatchObject({
      kind: 'syntax',
      sqlState: '42601',
    })
    expect(await truth('SELECT count(*) FROM d.people')).toEqual([['5']])
  })

  it('cuts long values and returns them whole from get', async () => {
    const page = await browse(tbl('long'), { truncate: 10 })
    const [one, two] = page.records
    expect(one?.values).toEqual([
      '1',
      'ü'.repeat(10),
      { b64: Buffer.from('ab'.repeat(10), 'hex').toString('base64'), bytes: 10 },
      '{1,2,3,4,5',
      'tiny',
    ])
    const names = page.columns?.map((c) => c.name) ?? []
    expect(page.records.map((r) => r.truncated)).toEqual([[[names[1]], [names[2]], [names[3]]], [[names[1]]]])
    expect(two?.values).toEqual(['2', 'exactly ten'.slice(0, 10), { b64: 'AQIDBAU=', bytes: 5 }, '{1}', null])
    const eleven = await browse(tbl('long'), { truncate: 11 })
    expect(eleven.records[1]).not.toHaveProperty('truncated')
    expect((eleven.records[1]?.values as Cell[])[1]).toBe('exactly ten')
    const whole = await data.get(s, tbl('long'), one?.id as RecordId)
    const values = whole?.values as Cell[]
    expect(values[1]).toBe('ü'.repeat(5000))
    expect(values[2]).toMatchObject({ bytes: 4000 })
    expect((values[3] as string).length).toBeGreaterThan(8000)
    expect(whole?.id).toBe(one?.id)
  })

  it('returns null from get for a record that is not there, and refuses a forged identity', async () => {
    const [first] = (await browse(tbl('composite'))).records
    expect(decodeId(first?.id as string)).toEqual({ kind: 'key', values: ['1', 'x'] })
    const gone = Buffer.from(JSON.stringify(['k', '9', 'zz'])).toString('base64url')
    expect(await data.get(s, tbl('composite'), gone)).toBeNull()
    await expect(data.get(s, tbl('composite'), 'not-an-id!')).rejects.toThrow(/not valid/)
    await expect(data.get(s, tbl('composite'), Buffer.from('{"a":1}').toString('base64url'))).rejects.toThrow(
      /not valid/,
    )
    const short = Buffer.from(JSON.stringify(['k', '1'])).toString('base64url')
    await expect(data.get(s, tbl('composite'), short)).rejects.toThrow(/does not fit the key/)
    const row = Buffer.from(JSON.stringify(['r', '1', '(0,1)', 'a'.repeat(32)])).toString('base64url')
    expect(connector.normaliseError(await data.get(s, tbl('composite'), row).catch((e) => e))).toMatchObject({
      kind: 'conflict',
    })
  })
})

describe('count', () => {
  it('counts exactly, estimates, or decides by the size', async () => {
    const big = { container: tbl('big'), filter: null }
    expect(await data.count(s, { ...big, mode: 'exact' } as never)).toEqual({
      value: 120000,
      quality: 'exact',
    })
    const est = await data.count(s, { ...big, mode: 'estimate' } as never)
    expect(est.quality).toBe('estimated')
    expect(est.value).toBeGreaterThan(100000)
    expect(await data.count(s, big)).toEqual(est)
    const filtered = await data.count(s, {
      container: tbl('big'),
      filter: { field: ['bucket'], op: 'eq', value: '3' },
    })
    expect(filtered.quality).toBe('exact')
    expect(filtered.value).toBe(17143)
    const most = await data.count(s, {
      container: tbl('big'),
      filter: { field: ['id'], op: 'gt', value: '10000' },
    })
    expect(most.quality).toBe('estimated')
    expect(most.value).toBeGreaterThan(90000)
    expect(
      await data.count(s, { container: tbl('big'), filter: { field: ['id'], op: 'le', value: '10' } }),
    ).toEqual({ value: 10, quality: 'exact' })
  })

  it('counts views and tables that were never analysed', async () => {
    expect(await data.count(s, { container: tbl('people_names', 'view'), filter: null })).toEqual({
      value: 5,
      quality: 'exact',
    })
    expect(await data.count(s, { container: tbl('keyless'), filter: null })).toEqual({
      value: 4,
      quality: 'exact',
    })
    expect(await data.count(s, { container: tbl('events'), filter: null })).toEqual({
      value: 3,
      quality: 'exact',
    })
  })
})

describe('record identity', () => {
  it('uses the primary key, also when it has several columns', async () => {
    const page = await browse(tbl('composite'))
    expect(page.records.map((r) => decodeId(r.id as string))).toEqual([
      { kind: 'key', values: ['1', 'x'] },
      { kind: 'key', values: ['1', 'y'] },
      { kind: 'key', values: ['2', 'x'] },
    ])
    const res = await data.apply(s, {
      container: tbl('composite'),
      changes: [
        { op: 'update', id: page.records[1]?.id as RecordId, set: [set('c', 'changed'), set('b', 'z')] },
      ],
    })
    expect(decodeId(res.results[0]?.id as string)).toEqual({ kind: 'key', values: ['1', 'z'] })
    expect(await truth('SELECT a, b, c FROM d.composite ORDER BY a, b')).toEqual([
      ['1', 'x', 'one-x'],
      ['1', 'z', 'changed'],
      ['2', 'x', 'two-x'],
    ])
  })

  it('falls back to the smallest unique index without nullable columns', async () => {
    const page = await browse(tbl('uniq'))
    // not the nullable unique column, not the partial index, not the wider key
    expect(page.records.map((r) => decodeId(r.id as string))).toEqual([
      { kind: 'key', values: ['c1'] },
      { kind: 'key', values: ['c2'] },
    ])
    const res = await data.apply(s, {
      container: tbl('uniq'),
      changes: [{ op: 'delete', id: page.records[0]?.id as RecordId }],
    })
    expect(res.results).toEqual([{ affected: 1, id: null }])
    expect(await truth('SELECT code FROM d.uniq')).toEqual([['c2']])
  })

  it('addresses rows of a keyless table by their place and what they held', async () => {
    const page = await browse(tbl('keyless'))
    const ids = page.records.map((r) => decodeId(r.id as string))
    expect(ids.every((i) => i.kind === 'row')).toBe(true)
    expect(new Set(page.records.map((r) => r.id)).size).toBe(4)
    // two rows with the same values: only the addressed one changes
    const res = await data.apply(s, {
      container: tbl('keyless'),
      changes: [{ op: 'update', id: page.records[1]?.id as RecordId, set: [set('label', 'second twin')] }],
    })
    expect(res.results[0]?.affected).toBe(1)
    expect(res.results[0]?.id).not.toBe(page.records[1]?.id)
    expect(await truth('SELECT n, label FROM d.keyless ORDER BY n NULLS LAST, label')).toEqual([
      ['1', 'same'],
      ['1', 'second twin'],
      ['2', 'other'],
      [null, null],
    ])
    // the identity it had is spent
    const again = await data.apply(s, {
      container: tbl('keyless'),
      changes: [{ op: 'update', id: page.records[1]?.id as RecordId, set: [set('label', 'never')] }],
    })
    expect(again.results[0]).toMatchObject({ affected: 0, error: { kind: 'conflict' } })
    expect(await data.get(s, tbl('keyless'), page.records[1]?.id as RecordId)).toBeNull()
    // the one it has now works, and so does the all-NULL row
    const got = await data.get(s, tbl('keyless'), res.results[0]?.id as RecordId)
    expect(got?.values).toEqual(['1', 'second twin'])
    const del = await data.apply(s, {
      container: tbl('keyless'),
      changes: [{ op: 'delete', id: page.records[3]?.id as RecordId }],
    })
    expect(del.results).toEqual([{ affected: 1, id: null }])
    expect(await truth('SELECT count(*) FROM d.keyless')).toEqual([['3']])
  })

  it('does not touch a keyless row that someone else changed, even at the same place', async () => {
    const page = await browse(tbl('keyless'), { filter: { field: ['n'], op: 'eq', value: '2' } })
    const stale = page.records[0]?.id as RecordId
    await admin(DB, `UPDATE d.keyless SET label = 'changed elsewhere' WHERE n = 2`)
    const res = await data.apply(s, {
      container: tbl('keyless'),
      changes: [
        { op: 'insert', values: [set('n', '77')] },
        { op: 'delete', id: stale },
      ],
    })
    expect(res.results[0]).toEqual({ affected: 0, id: null })
    expect(res.results[1]).toMatchObject({ affected: 0, error: { kind: 'conflict' } })
    expect(res.results[1]?.error?.message).toMatch(/changed or removed/)
    // the insert before it was rolled back with it
    expect(await truth(`SELECT count(*) FROM d.keyless WHERE n = 77 OR label = 'changed elsewhere'`)).toEqual(
      [['1']],
    )
    expect((s as PgSession).txStatus).toBe('I')
  })

  it('addresses rows of a keyless partitioned table through their partition', async () => {
    const page = await browse(tbl('events'))
    const ids = page.records.map((r) => decodeId(r.id as string))
    expect(new Set(ids.map((i) => (i.kind === 'row' ? i.tableoid : ''))).size).toBe(2)
    expect(new Set(page.records.map((r) => r.id)).size).toBe(3)
    const old = page.records.find((r) => (r.values as Cell[])[1] === 'old')
    // moving the row to another partition gives it a new address
    const res = await data.apply(s, {
      container: tbl('events'),
      changes: [
        { op: 'update', id: old?.id as RecordId, set: [set('at', '2024-01-02'), set('kind', 'moved')] },
      ],
    })
    expect(res.results[0]?.error).toBeUndefined()
    const now = decodeId(res.results[0]?.id as string)
    expect(now.kind === 'row' && now.tableoid).not.toBe(
      (decodeId(old?.id as string) as { tableoid: string }).tableoid,
    )
    expect((await data.get(s, tbl('events'), res.results[0]?.id as RecordId))?.values).toEqual([
      '2024-01-02',
      'moved',
    ])
    expect(await truth('SELECT count(*) FROM d.events_2023')).toEqual([['0']])
    const twin = page.records.filter((r) => (r.values as Cell[])[1] === 'new')
    const del = await data.apply(s, {
      container: tbl('events'),
      changes: [{ op: 'delete', id: twin[0]?.id as RecordId }],
    })
    expect(del.results[0]?.affected).toBe(1)
    expect(await truth(`SELECT count(*) FROM d.events WHERE kind = 'new'`)).toEqual([['1']])
    // a partition is a table of its own
    const part = await browse(tbl('events_2024'))
    expect(part.records).toHaveLength(2)
    const ins = await data.apply(s, {
      container: tbl('events'),
      changes: [{ op: 'insert', values: [set('at', '2023-03-03'), set('kind', 'routed')] }],
    })
    expect((await data.get(s, tbl('events'), ins.results[0]?.id as RecordId))?.values).toEqual([
      '2023-03-03',
      'routed',
    ])
  })

  it('uses the key of a partitioned table', async () => {
    const page = await browse(tbl('parted_pk'))
    expect(page.records.map((r) => decodeId(r.id as string))).toEqual([
      { kind: 'key', values: ['eu', '1'] },
      { kind: 'key', values: ['us', '1'] },
    ])
    const res = await data.apply(s, {
      container: tbl('parted_pk'),
      changes: [
        { op: 'update', id: page.records[0]?.id as RecordId, set: [set('region', 'us'), set('id', '2')] },
      ],
    })
    expect(decodeId(res.results[0]?.id as string)).toEqual({ kind: 'key', values: ['us', '2'] })
    expect(await truth('SELECT count(*) FROM d.parted_pk_us')).toEqual([['2']])
  })

  it('gives records of a view no identity, and those of a materialised view one for reading', async () => {
    const view = await browse(tbl('people_names', 'view'), { limit: 2, truncate: 1 })
    expect(view.records.map((r) => r.id)).toEqual([null, null])
    // nothing is cut where the whole value could not be fetched again
    expect(view.records.map((r) => r.values)).toEqual([
      ['1', 'Ann'],
      ['2', 'bob'],
    ])
    expect(view.columns?.[1]?.source).toEqual({ container: tbl('people_names', 'view'), field: 'name' })
    const mat = await browse(tbl('people_mat', 'matview'), { limit: 1 })
    expect(decodeId(mat.records[0]?.id as string).kind).toBe('row')
    expect((await data.get(s, tbl('people_mat', 'matview'), mat.records[0]?.id as RecordId))?.values).toEqual(
      ['1', 'Ann'],
    )
    const grouped = await browse(tbl('age_groups', 'view'), { sort: [{ field: ['age'], dir: 'asc' }] })
    expect(grouped.records.map((r) => r.values)).toEqual([
      ['25', '2'],
      ['31', '1'],
      ['40', '1'],
      [null, '1'],
    ])
  })
})

describe('apply', () => {
  it('inserts with defaults, functions and explicit NULL, and returns the new identity', async () => {
    const res = await data.apply(s, {
      container: tbl('defaults'),
      changes: [
        { op: 'insert', values: [] },
        {
          op: 'insert',
          values: [
            set('label', null, { useDefault: true }),
            set('opt', null),
            set('made', null, { fn: 'now()' }),
            set('digest', 'abc', { fn: 'md5' }),
            set('uid', null, { fn: 'gen_random_uuid()' }),
            set('seq', '500'),
          ],
        },
        {
          op: 'insert',
          values: [set('label', 'MiXeD', { fn: 'lower' }), set('digest', null, { fn: 'upper' })],
        },
      ],
    })
    expect(res.results.map((r) => [r.affected, r.error])).toEqual([
      [1, undefined],
      [1, undefined],
      [1, undefined],
    ])
    expect(res.results.map((r) => decodeId(r.id as string))).toEqual([
      { kind: 'key', values: ['1'] },
      { kind: 'key', values: ['2'] },
      { kind: 'key', values: ['3'] },
    ])
    expect(res.executed.map((q) => q.text.split(' ').slice(0, 2).join(' '))).toEqual([
      'INSERT INTO',
      'INSERT INTO',
      'INSERT INTO',
    ])
    expect(res.executed[0]?.text).toContain('DEFAULT VALUES')
    expect(res.executed[1]?.params).toEqual(['abc', '500'])
    const rows = await truth(
      `SELECT id, seq, label, opt, req, twice, digest, uid IS NOT NULL, made > now() - interval '1 minute' FROM d.defaults ORDER BY id`,
    )
    expect(rows).toEqual([
      ['1', '1', 'unnamed', null, 'r', '2', null, 'f', 't'],
      ['2', '500', 'unnamed', null, 'r', '1000', '900150983cd24fb0d6963f7d28e17f72', 't', 't'],
      ['3', '2', 'mixed', null, 'r', '4', null, 'f', 't'],
    ])
  })

  it('unsets a column to NULL, or to its default when it cannot be NULL', async () => {
    const [, second] = (await browse(tbl('defaults'))).records
    const res = await data.apply(s, {
      container: tbl('defaults'),
      changes: [
        {
          op: 'update',
          id: second?.id as RecordId,
          set: [set('label', 'named')],
          unset: [['digest'], ['req'], ['uid']],
        },
      ],
    })
    expect(res.results[0]?.error).toBeUndefined()
    expect(res.executed[0]?.text).toMatch(/"digest" = NULL, "req" = DEFAULT, "uid" = NULL/)
    expect(await truth('SELECT label, digest, req, uid FROM d.defaults WHERE id = 2')).toEqual([
      ['named', null, 'r', null],
    ])
  })

  it('refuses what cannot be written before running anything', async () => {
    const [first] = (await browse(tbl('defaults'))).records
    const id = first?.id as RecordId
    const bad: [ChangeSet['changes'][number], RegExp][] = [
      [{ op: 'insert', values: [set('twice', '4')] }, /generated column/],
      [{ op: 'update', id, set: [], unset: [['twice']] }, /generated column/],
      [{ op: 'insert', values: [set('nope', '1')] }, /no column "nope"/],
      [{ op: 'insert', values: [set('label', 'x', { fn: 'pg_sleep' })] }, /Unknown function/],
      [{ op: 'insert', values: [set('label', 'x', { fn: 'constructor' })] }, /Unknown function/],
      [{ op: 'insert', values: [set('label', { map: { a: 'b' } })] }, /must be text/],
      [{ op: 'replace', id, record: { label: 'x' } }, /not replaced as a whole/],
      [{ op: 'update', id: 'garbage', set: [set('label', 'x')] }, /not valid/],
      [{ op: 'update', id, set: [] }, /changes nothing/],
    ]
    for (const [change, message] of bad) {
      await expect(
        data.apply(s, {
          container: tbl('defaults'),
          changes: [{ op: 'insert', values: [set('label', 'must not appear')] }, change],
        }),
        JSON.stringify(change),
      ).rejects.toThrow(message)
      await expect(data.preview(s, { container: tbl('defaults'), changes: [change] })).rejects.toThrow(
        message,
      )
    }
    expect(await truth(`SELECT count(*) FROM d.defaults WHERE label = 'must not appear'`)).toEqual([['0']])
  })

  it('rolls everything back when one change fails, and says which', async () => {
    const page = await browse(tbl('composite'))
    const res = await data.apply(s, {
      container: tbl('composite'),
      changes: [
        { op: 'insert', values: [set('a', '9'), set('b', 'new')] },
        { op: 'update', id: page.records[0]?.id as RecordId, set: [set('c', 'touched')] },
        { op: 'insert', values: [set('a', '2'), set('b', 'x')] },
        { op: 'delete', id: page.records[1]?.id as RecordId },
      ],
    })
    expect(res.atomicity).toBe('all')
    expect(res.results.map((r) => r.affected)).toEqual([0, 0, 0, 0])
    expect(res.results.map((r) => r.error?.kind)).toEqual([undefined, undefined, 'constraint', undefined])
    expect(res.results[2]?.error).toMatchObject({ sqlState: '23505', engine: 'postgresql' })
    expect(res.executed).toHaveLength(3)
    expect(await truth('SELECT a, b, c FROM d.composite ORDER BY a, b')).toEqual([
      ['1', 'x', 'one-x'],
      ['1', 'z', 'changed'],
      ['2', 'x', 'two-x'],
    ])
    expect((s as PgSession).txStatus).toBe('I')
  })

  it('applies several changes in one transaction', async () => {
    const page = await browse(tbl('composite'))
    const res = await data.apply(s, {
      container: tbl('composite'),
      changes: [
        { op: 'delete', id: page.records[2]?.id as RecordId },
        { op: 'insert', values: [set('a', '2'), set('b', 'x'), set('c', 'replaced')] },
        { op: 'update', id: page.records[0]?.id as RecordId, set: [set('c', null)] },
      ],
    })
    expect(res.results.map((r) => r.affected)).toEqual([1, 1, 1])
    expect(await truth('SELECT a, b, c FROM d.composite ORDER BY a, b')).toEqual([
      ['1', 'x', null],
      ['1', 'z', 'changed'],
      ['2', 'x', 'replaced'],
    ])
  })

  it('reports a record that is gone as a conflict', async () => {
    const gone = Buffer.from(JSON.stringify(['k', '9', 'zz'])).toString('base64url')
    const res = await data.apply(s, {
      container: tbl('composite'),
      changes: [{ op: 'update', id: gone, set: [set('c', 'x')] }],
    })
    expect(res.results[0]).toMatchObject({
      affected: 0,
      id: null,
      error: { kind: 'conflict', engine: 'postgresql' },
    })
  })

  it('reports a missing privilege, and leaves the session usable', async () => {
    const [row] = (await browse(tbl('readonly'))).records
    const res = await data.apply(s, {
      container: tbl('readonly'),
      changes: [{ op: 'update', id: row?.id as RecordId, set: [set('v', 'x')] }],
    })
    expect(res.results[0]?.error).toMatchObject({ kind: 'permission', sqlState: '42501' })
    expect(await truth('SELECT v FROM d.readonly')).toEqual([['look']])
    expect((await browse(tbl('readonly'))).records).toHaveLength(1)
  })

  it('previews the statements without running them', async () => {
    const page = await browse(tbl('people'), { limit: 1 })
    const before = await truth('SELECT count(*), max(name) FROM d.people')
    const out = await data.preview(s, {
      container: tbl('people'),
      changes: [
        {
          op: 'insert',
          values: [set('id', '50'), set('name', 'Zed'), set('pic', { b64: '3q2+7w==', bytes: 4 })],
        },
        { op: 'update', id: page.records[0]?.id as RecordId, set: [set('name', 'Anna')], unset: [['age']] },
        { op: 'delete', id: page.records[0]?.id as RecordId },
      ],
    })
    expect(out).toEqual([
      {
        language: 'sql:postgresql',
        text: 'INSERT INTO "d"."people" AS _r ("id", "name", "pic") VALUES ($1::"pg_catalog"."int4", $2::"pg_catalog"."text", $3::"pg_catalog"."bytea") RETURNING _r."id"::pg_catalog.text',
        params: ['50', 'Zed', '\\xdeadbeef'],
      },
      {
        language: 'sql:postgresql',
        text: 'UPDATE "d"."people" AS _r SET "name" = $1::"pg_catalog"."text", "age" = NULL WHERE _r."id" = $2::"pg_catalog"."int4" RETURNING _r."id"::pg_catalog.text',
        params: ['Anna', '1'],
      },
      {
        language: 'sql:postgresql',
        text: 'DELETE FROM "d"."people" AS _r WHERE _r."id" = $1::"pg_catalog"."int4"',
        params: ['1'],
      },
    ])
    expect(await truth('SELECT count(*), max(name) FROM d.people')).toEqual(before)
  })

  it('writes through a simple view and refuses to address its records', async () => {
    const ins = await data.apply(s, {
      container: tbl('people_names', 'view'),
      changes: [{ op: 'insert', values: [set('id', '60'), set('name', 'via view')] }],
    })
    expect(ins.results).toEqual([{ affected: 1, id: null }])
    expect(await truth('SELECT name FROM d.people WHERE id = 60')).toEqual([['via view']])
    await admin(DB, 'DELETE FROM d.people WHERE id = 60')
    await expect(
      data.apply(s, { container: tbl('people_names', 'view'), changes: [{ op: 'delete', id: 'abc' }] }),
    ).rejects.toThrow(/cannot be addressed/)
    const grouped = await data.apply(s, {
      container: tbl('age_groups', 'view'),
      changes: [{ op: 'insert', values: [set('age', '1')] }],
    })
    expect(grouped.results[0]?.error?.sqlState).toBe('55000')
  })

  it('refuses while the session has a transaction open', async () => {
    const own = await connector.openDedicated(request(dbScope(DB), { creds: PLAIN }))
    await collect(own.execute(sql('BEGIN')))
    await expect(
      data.apply(own, { container: tbl('keyless'), changes: [{ op: 'insert', values: [set('n', '5')] }] }),
    ).rejects.toThrow(/open transaction/)
    own.release()
  })

  it('reads and writes a table whose names are hostile', async () => {
    const weird = tbl(WEIRD_TABLE, 'table', WEIRD_SCHEMA)
    const page = await browse(weird, {
      filter: {
        and: [
          { field: ['Ünï "q"'], op: 'ne', value: 'zzz' },
          { field: ['$1'], op: 'like', value: '%' },
          { field: ['_r'], op: 'isNotNull' },
        ],
      },
      sort: [{ field: ['select'], dir: 'desc' }],
    })
    expect(page.columns?.map((c) => c.name)).toEqual(['col one', 'Ünï "q"', '$1', 'select', '_r'])
    expect(page.records.map((r) => r.values)).toEqual([
      ['2', 'e', 'f', 'g', 'h'],
      ['1', 'a', 'b', 'c', 'd'],
    ])
    const res = await data.apply(s, {
      container: weird,
      changes: [
        {
          op: 'update',
          id: page.records[0]?.id as RecordId,
          set: [set('Ünï "q"', `"; DROP TABLE d.people; --`), set('_r', `'`)],
          unset: [['$1']],
        },
        { op: 'insert', values: [set('col one', '3'), set('select', 'from')] },
        { op: 'delete', id: page.records[1]?.id as RecordId },
      ],
    })
    expect(res.results.map((r) => r.error)).toEqual([undefined, undefined, undefined])
    expect((await browse(weird)).records.map((r) => r.values)).toEqual([
      ['2', `"; DROP TABLE d.people; --`, null, 'g', `'`],
      ['3', null, null, 'from', null],
    ])
    expect(await data.count(s, { container: weird, filter: null })).toEqual({ value: 2, quality: 'exact' })
    expect(await truth('SELECT count(*) FROM d.people')).toEqual([['5']])
  })
})

describe('insert form', () => {
  it('says what each column gets when nothing is entered', async () => {
    const form = await data.insertForm(s, tbl('defaults'))
    expect(form.container).toEqual(tbl('defaults'))
    const fields = form.fields
    expect(fields.map((f) => [f.path[0], f.initial, f.editable, f.identity, f.generated])).toEqual([
      ['id', 'default', false, 'always', false],
      ['seq', 'default', true, 'by-default', false],
      ['label', 'default', true, null, false],
      ['made', 'default', true, null, false],
      ['opt', 'null', true, null, false],
      ['req', 'default', true, null, false],
      ['twice', 'default', false, null, true],
      ['digest', 'null', true, null, false],
      ['uid', 'null', true, null, false],
    ])
    for (const f of fields) expect(f.path).toHaveLength(1)
    const by = Object.fromEntries(fields.map((f) => [f.path[0], f]))
    expect(by.twice?.native).toEqual({ generatedKind: 'stored' })
    expect(by.label).toMatchObject({ default: `'unnamed'::text`, nullable: false, nativeType: 'text' })
    expect(by.made?.default).toBe('now()')
    expect(by.twice?.default).toBeNull()
    const people = (await data.insertForm(s, tbl('people'))).fields
    expect(people.slice(0, 3).map((f) => [f.path[0], f.initial])).toEqual([
      ['id', 'value'],
      ['name', 'value'],
      ['age', 'null'],
    ])
  })
})

describe('find and replace', () => {
  it('keeps letter case under a case-insensitive collation (phpMyAdmin 07ee973535)', async () => {
    await admin(
      DB,
      `CREATE COLLATION IF NOT EXISTS d.ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
       CREATE TABLE d.codes (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, code text COLLATE d.ci);
       INSERT INTO d.codes (code) VALUES ('AB1'), ('Ab1'), ('ab1'), ('Ab1');
       GRANT ALL ON d.codes TO PUBLIC`,
    )
    const req = { container: tbl('codes'), field: ['code'], find: '[0-9]', replaceWith: 'X', regex: true }
    // in the order of the database's collation, which may put lower case first
    const preview = [...((await data.replacePreview?.(s, req)) ?? [])].sort((a, b) =>
      a.original < b.original ? -1 : 1,
    )
    expect(preview).toEqual([
      { original: 'AB1', replaced: 'ABX', count: 1 },
      { original: 'Ab1', replaced: 'AbX', count: 2 },
      { original: 'ab1', replaced: 'abX', count: 1 },
    ])
    expect((await data.replaceText?.(s, req))?.affected).toBe(4)
    const page = await browse(tbl('codes'), { sort: [{ field: ['id'], dir: 'asc' }] })
    expect(page.records.map((r) => (r.values as Cell[])[1])).toEqual(['ABX', 'AbX', 'abX', 'AbX'])
  })
})
