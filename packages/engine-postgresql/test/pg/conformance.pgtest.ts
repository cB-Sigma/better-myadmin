import { type Cell, type ObjectRef, ref } from '@bettermyadmin/engine-api'
import {
  type ConformanceTarget,
  type FixtureDefinition,
  type TypeSample,
  type TypedField,
  engineConformance,
} from '@bettermyadmin/engine-api/conformance'
import { quoteIdentAlways as quoteIdent, quoteLiteral } from '@bettermyadmin/pg-sql'
import { PG_SQL } from '../../src/descriptor/index.ts'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import { admin, dropDatabase, freshDatabase, named, request } from './support.ts'

/**
 * The engine boundary's conformance suite against this engine
 * (docs/architecture/18-multi-engine.md#testing): the same file of expectations every engine runs.
 * This file is the loader: the neutral fixture as PostgreSQL definitions, and samples for the types
 * the type catalogue lists.
 */
const DB = named('conformance')
const SCHEMA = 'conf'
const OUTSIDE = 'conf_outside'
const at = (name: string) => `${quoteIdent(SCHEMA)}.${quoteIdent(name)}`
const tableRef = (name: string): ObjectRef => ref(1, ['database', DB], ['schema', SCHEMA], ['table', name])
const lit = (text: string | null) => (text === null ? 'NULL' : quoteLiteral(text))

function fixtureSql(fixture: FixtureDefinition): string {
  const out = [`DROP SCHEMA IF EXISTS ${quoteIdent(SCHEMA)} CASCADE`, `CREATE SCHEMA ${quoteIdent(SCHEMA)}`]
  for (const c of fixture.containers) {
    const columns = c.fields.map(
      (f) =>
        `${quoteIdent(f.name)} ${f.rep === 'integer' ? 'integer' : 'text'}${f.nullable ? '' : ' NOT NULL'}`,
    )
    if (c.key !== null) columns.push(`PRIMARY KEY (${c.key.map((k) => quoteIdent(k)).join(', ')})`)
    for (const r of c.references ?? []) {
      columns.push(
        `FOREIGN KEY (${r.fields.map(quoteIdent).join(', ')}) REFERENCES ${at(r.container)} (${r.targetFields.map(quoteIdent).join(', ')})`,
      )
    }
    out.push(`CREATE TABLE ${at(c.name)} (${columns.join(', ')})`)
    if (c.records.length > 0) {
      out.push(
        `INSERT INTO ${at(c.name)} VALUES ${c.records.map((r) => `(${r.map(lit).join(', ')})`).join(', ')}`,
      )
    }
  }
  // a reference from another schema of the database into the fixture's
  out.push(
    `DROP SCHEMA IF EXISTS ${quoteIdent(OUTSIDE)} CASCADE`,
    `CREATE SCHEMA ${quoteIdent(OUTSIDE)}`,
    `CREATE TABLE ${quoteIdent(OUTSIDE)}.far_parts (id integer PRIMARY KEY, item_id integer REFERENCES ${at('items')} (id))`,
    `INSERT INTO ${quoteIdent(OUTSIDE)}.far_parts VALUES (1, 2)`,
  )
  return out.join(';\n')
}

const bytes = (...b: number[]): Cell => ({ b64: Buffer.from(b).toString('base64'), bytes: b.length })
const same = (...values: Cell[]): TypeSample[] => values.map((value) => ({ value }))

interface TypedSpec {
  /** The column's type, when the listed name alone is not what the samples need. */
  ddl?: string
  samples: TypeSample[]
  operands?: TypedField['operands']
}

const TEXTS = same('plain', 'tab\there', 'quo\'te "d" \\ %_', 'ünï ☃ 𝄞', '')
const PATTERN = { like: 'pl%', notLike: 'pl%', ilike: 'PL%', notIlike: 'PL%', regex: '^pl', iregex: '^PL' }

/** A column and its samples for the types the PostgreSQL type catalogue lists in a fresh database. */
const TYPED: Readonly<Record<string, TypedSpec>> = {
  smallint: { samples: same('-32768', '32767', '0') },
  integer: { samples: same('-2147483648', '2147483647') },
  bigint: { samples: same('-9223372036854775808', '9223372036854775807', '9007199254740993') },
  numeric: {
    samples: same('0.1', '1.10', '123456789012345678901234567890.123456789012345678901234567890', 'NaN'),
  },
  real: { samples: same('1.5', '-0.25', '3.4028235e+38', 'NaN', 'Infinity') },
  'double precision': { samples: same('0.1', '0.30000000000000004', '5e-324', 'NaN', '-Infinity') },
  smallserial: { samples: same('7') },
  serial: { samples: same('7') },
  bigserial: { samples: same('9007199254740993') },
  money: { samples: [{ value: '12.34', stored: '$12.34' }] },
  'character varying': { ddl: 'character varying(190)', samples: TEXTS, operands: PATTERN },
  character: { ddl: 'character(5)', samples: same('plain', 'ünï ☃'), operands: PATTERN },
  text: { samples: TEXTS, operands: PATTERN },
  date: { samples: same('2024-02-29', '0001-01-01', 'infinity') },
  'time without time zone': { samples: same('12:34:56.123456', '00:00:00', '24:00:00') },
  'time with time zone': { samples: same('12:34:56.123456+05:30', '00:00:00+00') },
  'timestamp without time zone': { samples: same('2024-02-29 23:59:59.123456', 'infinity') },
  'timestamp with time zone': { samples: same('-infinity', 'infinity') },
  interval: { samples: same('1 day 02:03:04', '1 year 2 mons', '-00:00:01') },
  boolean: { samples: same('t', 'f') },
  bytea: { samples: same(bytes(0, 1, 2, 255, 254, 39, 92), bytes(), bytes(65, 66, 67)) },
  json: { samples: same('{"a": 1,  "b": [true, null, "ü"]}', '"text"', 'null'), operands: PATTERN },
  jsonb: { samples: same('{"a": 1, "b": [true, null, "ü"]}', '[1, 2.5, "x"]'), operands: PATTERN },
  uuid: {
    samples: same('123e4567-e89b-12d3-a456-426614174000', 'ffffffff-ffff-ffff-ffff-ffffffffffff'),
    operands: {
      like: '123%',
      notLike: '123%',
      ilike: '123%',
      notIlike: '123%',
      regex: '^123',
      iregex: '^123',
    },
  },
  inet: { samples: same('192.168.0.1', '::1', '10.0.0.0/8') },
  cidr: { samples: same('10.0.0.0/8', '2001:db8::/32') },
  macaddr: { samples: same('08:00:2b:01:02:03') },
  macaddr8: { samples: same('08:00:2b:01:02:03:04:05') },
  bit: { ddl: 'bit(8)', samples: same('10101010', '00000000') },
  'bit varying': { samples: same('101', '') },
  point: { samples: same('(1,2)', '(-1.5,2.25)') },
  line: { samples: same('{1,-1,0}') },
  lseg: { samples: same('[(0,0),(1,1)]') },
  box: { samples: same('(1,1),(0,0)') },
  path: { samples: same('((0,0),(1,1),(2,0))', '[(0,0),(1,1)]') },
  polygon: { samples: same('((0,0),(4,0),(4,4))') },
  circle: { samples: same('<(0,0),1>') },
  tsvector: { samples: same("'cat':3 'fat':2") },
  tsquery: { samples: same("'fat' & 'rat'") },
  int4range: { samples: same('[1,10)', 'empty') },
  int8range: { samples: same('[1,9007199254740993)') },
  numrange: { samples: same('[1.5,2.5]', '(,)') },
  tsrange: { samples: same('["2024-01-01 00:00:00","2024-01-02 00:00:00")') },
  tstzrange: { samples: same('empty') },
  daterange: { samples: same('[2024-01-01,2024-02-01)') },
  xml: { samples: same('<a b="1">text</a>'), operands: { ...PATTERN, like: '<a%', regex: '^<a' } },
}

function target(): ConformanceTarget {
  const engine = createPostgresqlEngine()
  return {
    engine,
    request: (scope) => request(scope, { loginKey: `conformance-${process.pid}` }),
    wrongCredentials: { user: named('nobody'), password: 'not-the-password' },
    async load(fixture) {
      await admin(DB, fixtureSql(fixture))
      return {
        namespace: ref(1, ['database', DB], ['schema', SCHEMA]),
        containers: Object.fromEntries(fixture.containers.map((c) => [c.name, tableRef(c.name)])),
        outside: ref(1, ['database', DB], ['schema', OUTSIDE], ['table', 'far_parts']),
      }
    },
    async loadTyped(listed) {
      const fields: TypedField[] = []
      const skipped: { listed: string; reason: string }[] = []
      const columns = ['k integer PRIMARY KEY']
      for (const type of listed) {
        const spec = TYPED[type]
        if (spec === undefined) {
          skipped.push({ listed: type, reason: 'the suite has no samples for this type' })
          continue
        }
        const field = `c_${type.replace(/ /g, '_')}`
        columns.push(`${quoteIdent(field)} ${spec.ddl ?? type}`)
        fields.push({
          field,
          listed: type,
          samples: spec.samples,
          ...(spec.operands !== undefined ? { operands: spec.operands } : {}),
        })
      }
      // a domain: a type of the database's own on top of a listed one
      if (listed.includes('character varying')) {
        columns.push(`c_word ${at('word')}`)
        fields.push({
          field: 'c_word',
          listed: 'character varying',
          userType: `${SCHEMA}.word`,
          samples: same('plain', ''),
          operands: PATTERN,
        })
      }
      await admin(
        DB,
        `DROP TABLE IF EXISTS ${at('typed')}; DROP DOMAIN IF EXISTS ${at('word')};
         CREATE DOMAIN ${at('word')} AS character varying(190);
         CREATE TABLE ${at('typed')} (${columns.join(', ')})`,
      )
      return { container: tableRef('typed'), key: 'k', fields, skipped }
    },
    unload: () => dropDatabase(DB),
    native: {
      language: PG_SQL,
      selectOne: 'SELECT 1',
      syntaxError: 'SELEC 1',
      slow: 'SELECT pg_sleep(20)',
      rawFilter: '"qty" > 250',
      failsOnLine: { text: 'SELECT 1,\n  2,\n  FROM nowhere', line: 3 },
      echo: { text: 'SELECT $1::text', bytes: 'SELECT $1::bytea' },
      changing: (items) => {
        const [schema, name] = [items.path[1]?.name ?? '', items.path[2]?.name ?? '']
        const q = `"${schema}"."${name}"`
        return [
          { text: `INSERT INTO ${q} (id) VALUES (999)`, effect: 'data' },
          { text: `UPDATE ${q} SET qty = 1 WHERE id = 1`, effect: 'data' },
          { text: `DELETE FROM ${q}`, effect: 'data' },
          { text: `TRUNCATE ${q}`, effect: 'data' },
          { text: `ALTER TABLE ${q} ADD COLUMN extra int`, effect: 'structure' },
          { text: `CREATE INDEX ON ${q} (qty)`, effect: 'structure' },
          { text: `DROP TABLE ${q}`, effect: 'structure' },
        ]
      },
      removeTags: `DELETE FROM ${at('tags')}`,
      readThenRemove: `SELECT 1; DELETE FROM ${at('tags')}`,
    },
  }
}

engineConformance(
  'postgresql',
  async () => {
    await freshDatabase(DB)
    return target()
  },
  {
    violations: {
      'rejects a query in a language the engine does not have':
        'Session.execute yields an error item of kind "other" where the contract asks for a rejection',
    },
  },
)
