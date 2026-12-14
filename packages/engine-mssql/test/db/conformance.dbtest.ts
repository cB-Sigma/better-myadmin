import { type Cell, type ObjectRef, ref } from '@bettermyadmin/engine-api'
import {
  type ConformanceTarget,
  type FixtureDefinition,
  type TypeSample,
  type TypedField,
  engineConformance,
} from '@bettermyadmin/engine-api/conformance'
import { quoteName } from '@bettermyadmin/mssql-sql'
import { MSSQL_TSQL, createMssqlEngine } from '../../src/server/index.ts'
import { admin, dropDatabase, freshDatabase, named, request } from './support.ts'

/**
 * The engine boundary's conformance suite against a SQL Server: the neutral fixture as T-SQL
 * definitions, samples for every type the type catalogue lists, and the containers of the engine's
 * own for an identity column and a rowversion.
 */
const DB = named('conformance')
/** A second database of the server, for a copy into another database. */
const OTHER = named('conformance_other')
const SCHEMA = 'conf'
const OUTSIDE = 'conf_outside'
const at = (name: string) => `${quoteName(SCHEMA)}.${quoteName(name)}`
const tableRef = (name: string): ObjectRef => ref(1, ['database', DB], ['schema', SCHEMA], ['table', name])
const lit = (text: string | null) => (text === null ? 'NULL' : `N'${text.replace(/'/g, "''")}'`)
const dropTable = (name: string) =>
  `IF OBJECT_ID(N'${at(name).replace(/'/g, "''")}', N'U') IS NOT NULL DROP TABLE ${at(name)}`

function fixtureBatches(fixture: FixtureDefinition): string[] {
  const out = [
    `IF OBJECT_ID(N'${OUTSIDE}.far_parts', N'U') IS NOT NULL DROP TABLE ${quoteName(OUTSIDE)}.far_parts`,
    ...[...fixture.containers].reverse().map((c) => dropTable(c.name)),
  ]
  // a text field of a key, or that references one, has a bounded type: nvarchar(max) cannot be indexed
  const bounded = new Set<string>()
  for (const c of fixture.containers) {
    for (const k of c.key ?? []) bounded.add(`${c.name}\u0000${k}`)
    for (const r of c.references ?? []) for (const f of r.fields) bounded.add(`${c.name}\u0000${f}`)
  }
  for (const c of fixture.containers) {
    const columns = c.fields.map(
      (f) =>
        `${quoteName(f.name)} ${
          f.rep === 'integer'
            ? 'int'
            : bounded.has(`${c.name}\u0000${f.name}`)
              ? 'nvarchar(190)'
              : 'nvarchar(max)'
        }${f.nullable ? ' NULL' : ' NOT NULL'}`,
    )
    if (c.key !== null) columns.push(`PRIMARY KEY (${c.key.map((k) => quoteName(k)).join(', ')})`)
    for (const r of c.references ?? []) {
      columns.push(
        `FOREIGN KEY (${r.fields.map((f) => quoteName(f)).join(', ')}) REFERENCES ${at(r.container)} (${r.targetFields.map((f) => quoteName(f)).join(', ')})`,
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
    `IF SCHEMA_ID(N'${OUTSIDE}') IS NULL EXEC(N'CREATE SCHEMA ${quoteName(OUTSIDE)}')`,
    `CREATE TABLE ${quoteName(OUTSIDE)}.far_parts (id int PRIMARY KEY, item_id int NULL REFERENCES ${at('items')} (id))`,
    `INSERT INTO ${quoteName(OUTSIDE)}.far_parts VALUES (1, 2)`,
  )
  return out
}

const bytes = (...b: number[]): Cell => ({ b64: Buffer.from(b).toString('base64'), bytes: b.length })
const same = (...values: Cell[]): TypeSample[] => values.map((value) => ({ value }))
const stored = (value: string, s: string): TypeSample => ({ value, stored: s })

interface TypedSpec {
  ddl?: string
  samples: TypeSample[]
  operands?: TypedField['operands']
}

const PATTERN = { like: 'pl%', notLike: 'pl%', contains: 'la', startsWith: 'pl', endsWith: 'in' }

const TYPED: Readonly<Record<string, TypedSpec>> = {
  bit: { samples: same('1', '0') },
  tinyint: { samples: same('0', '255') },
  smallint: { samples: same('-32768', '32767') },
  int: { samples: same('-2147483648', '2147483647') },
  bigint: { samples: same('-9223372036854775808', '9223372036854775807', '9007199254740993') },
  decimal: {
    ddl: 'decimal(38,10)',
    samples: [
      stored('0.1', '0.1000000000'),
      stored('1234567890123456789012345678.1234567891', '1234567890123456789012345678.1234567891'),
    ],
  },
  numeric: { ddl: 'numeric(10,2)', samples: [stored('1.1', '1.10'), stored('-99999999.99', '-99999999.99')] },
  money: { samples: [stored('12.34', '12.3400'), stored('922337203685477.5807', '922337203685477.5807')] },
  smallmoney: { samples: [stored('12.34', '12.3400'), stored('-214748.3648', '-214748.3648')] },
  // more digits than the server's own text of a float keeps (15 for float, 7 for real)
  float: {
    samples: same(
      '1.5',
      '0.1',
      '-0.25',
      '0.30000000000000004',
      '1.7976931348623157e+308',
      '2.2250738585072014e-308',
    ),
  },
  real: { samples: same('1.5', '-0.25', '0.1', '16777216', '1.1754944e-38', '3.4028235e+38') },
  char: { ddl: 'char(5)', samples: same('plain'), operands: PATTERN },
  varchar: {
    ddl: 'varchar(190)',
    samples: same('plain', 'tab\there', 'quo\'te "d" \\ %_', ''),
    operands: PATTERN,
  },
  nchar: { ddl: 'nchar(5)', samples: same('plain', 'ünï ☃'), operands: PATTERN },
  nvarchar: {
    ddl: 'nvarchar(max)',
    samples: same('plain', 'tab\there', 'quo\'te "d" \\ %_', 'ünï ☃ 𝄞', ''),
    operands: PATTERN,
  },
  text: { samples: same('plain'), operands: PATTERN },
  ntext: { samples: same('plain', 'ünï ☃'), operands: PATTERN },
  date: { samples: same('2024-02-29', '0001-01-01', '9999-12-31') },
  time: { ddl: 'time(7)', samples: same('12:34:56.1234567', '00:00:00.0000000', '23:59:59.9999999') },
  datetime: {
    samples: same('2024-02-29 23:59:59.123', '1753-01-01 00:00:00.000', '9999-12-31 23:59:59.997'),
  },
  smalldatetime: { samples: same('2024-02-29 23:59:00') },
  datetime2: {
    ddl: 'datetime2(7)',
    samples: same(
      '2024-02-29 23:59:59.1234567',
      '0001-01-01 00:00:00.0000000',
      '9999-12-31 23:59:59.9999999',
    ),
  },
  datetimeoffset: {
    ddl: 'datetimeoffset(7)',
    samples: same('2024-02-29 23:59:59.1234567 +05:30', '2024-01-01 00:00:00.0000000 -08:00'),
  },
  binary: { ddl: 'binary(3)', samples: same(bytes(65, 66, 67), bytes(0, 255, 39)) },
  varbinary: {
    ddl: 'varbinary(max)',
    samples: same(bytes(0, 1, 2, 255, 254, 39, 92), bytes(), bytes(65, 66, 67)),
  },
  image: { samples: same(bytes(0, 1, 2, 255)) },
  uniqueidentifier: {
    samples: same('123E4567-E89B-12D3-A456-426614174000', 'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF'),
  },
  xml: { samples: same('<a b="1">text</a>') },
  sql_variant: { samples: same('5', 'text') },
  hierarchyid: { samples: same('/1/2/', '/') },
  geometry: { samples: [stored('POINT(1 2)', 'POINT (1 2)')] },
  geography: { samples: [stored('POINT(1 2)', 'POINT (1 2)')] },
}

function target(): ConformanceTarget {
  return {
    engine: createMssqlEngine(),
    request: (scope) => request(scope, `conformance-${process.pid}`),
    wrongCredentials: { user: named('nobody'), password: 'Not-the-password-1' },
    async load(fixture) {
      await admin(
        DB,
        dropTable('numbered'),
        dropTable('versioned'),
        ...fixtureBatches(fixture),
        `CREATE TABLE ${at('numbered')} (id int IDENTITY(1,1) PRIMARY KEY, name nvarchar(100) NULL)`,
        `CREATE TABLE ${at('versioned')} (id int PRIMARY KEY, name nvarchar(100) NULL, rv rowversion)`,
        `INSERT INTO ${at('versioned')} (id, name) VALUES (1, N'first')`,
      )
      return {
        namespace: ref(1, ['database', DB], ['schema', SCHEMA]),
        containers: Object.fromEntries(fixture.containers.map((c) => [c.name, tableRef(c.name)])),
        numbered: tableRef('numbered'),
        versioned: tableRef('versioned'),
        outside: ref(1, ['database', DB], ['schema', OUTSIDE], ['table', 'far_parts']),
        otherDatabase: ref(1, ['database', OTHER]),
      }
    },
    async loadTyped(listed) {
      const fields: TypedField[] = []
      const skipped: { listed: string; reason: string }[] = []
      const columns = ['k int PRIMARY KEY']
      for (const type of listed) {
        const spec = TYPED[type]
        if (spec === undefined) {
          skipped.push({
            listed: type,
            reason: type === 'rowversion' ? 'the server sets it; a value cannot be written' : 'no samples',
          })
          continue
        }
        const field = `c_${type}`
        columns.push(`${quoteName(field)} ${spec.ddl ?? type} NULL`)
        fields.push({
          field,
          listed: type,
          samples: spec.samples,
          ...(spec.operands ? { operands: spec.operands } : {}),
        })
      }
      // an alias type: described as the system type it is made of
      columns.push(`c_word ${at('word')} NULL`)
      fields.push({
        field: 'c_word',
        listed: 'varchar',
        userType: `${SCHEMA}.word`,
        samples: same('plain', ''),
        operands: PATTERN,
      })
      await admin(
        DB,
        dropTable('typed'),
        `IF TYPE_ID(N'${SCHEMA}.word') IS NULL CREATE TYPE ${at('word')} FROM varchar(190)`,
        `CREATE TABLE ${at('typed')} (${columns.join(', ')})`,
      )
      return { container: tableRef('typed'), key: 'k', fields, skipped }
    },
    unload: async () => {
      await dropDatabase(DB)
      await dropDatabase(OTHER)
    },
    native: {
      language: MSSQL_TSQL,
      selectOne: 'SELECT 1',
      // 'SELEC 1' is no syntax error in T-SQL: a batch may start with the name of a procedure, so
      // it fails as "Could not find stored procedure 'SELEC'"
      syntaxError: 'SELECT FROM',
      slow: "WAITFOR DELAY '00:00:20'",
      rawFilter: '[qty] > 250',
      failsOnLine: { text: 'SELECT 1,\n  2,\n  FROM nowhere', line: 3 },
      echo: { text: 'SELECT @p0', bytes: 'SELECT @p0' },
      removeTags: `DELETE FROM ${at('tags')}`,
      changing: () => [
        { text: `INSERT INTO ${at('items')} (id) VALUES (900001)`, effect: 'data' },
        { text: `UPDATE ${at('items')} SET qty = 1 WHERE id = 900001`, effect: 'data' },
        { text: `UPDATE i SET qty = 1 FROM ${at('items')} AS i WHERE i.id = 900001`, effect: 'data' },
        { text: `DELETE FROM ${at('items')} WHERE id = 900001`, effect: 'data' },
        { text: `TRUNCATE TABLE ${at('items')}`, effect: 'data' },
        { text: `ALTER TABLE ${at('items')} ADD extra int NULL`, effect: 'structure' },
        { text: `CREATE INDEX ix_extra ON ${at('items')} (qty)`, effect: 'structure' },
        { text: `DROP TABLE ${at('items')}`, effect: 'structure' },
      ],
    },
  }
}

/** Tests of the suite the engine does not pass, each with what it does instead. None. */
const VIOLATIONS: Record<string, string> = {}

engineConformance(
  'mssql',
  async () => {
    await freshDatabase(DB)
    await admin(DB, `CREATE SCHEMA ${quoteName(SCHEMA)}`)
    await freshDatabase(OTHER)
    await admin(OTHER, `CREATE SCHEMA ${quoteName(SCHEMA)}`)
    return target()
  },
  { violations: VIOLATIONS },
)
