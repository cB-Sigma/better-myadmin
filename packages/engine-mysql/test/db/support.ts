import { resolveConfig } from '@bettermyadmin/config'
import type { Cell, ObjectRef, ResultItem } from '@bettermyadmin/engine-api'
import { ref } from '@bettermyadmin/engine-api'
import type {
  ConformanceTarget,
  FixtureDefinition,
  LoadedFixture,
  TypeSample,
  TypedField,
  TypedFixture,
} from '@bettermyadmin/engine-api/conformance'
import type { Credentials, Engine, Scope, ServerConfig, Session } from '@bettermyadmin/engine-api/server'
import { backquote, quoteString } from '@bettermyadmin/sql-gen'
import {
  MYSQL_SQL,
  MysqlConnector,
  type MysqlOpenRequest,
  PoolManager,
  connOf,
  createMysqlEngine,
  loginKey,
  standaloneMysqlHost,
} from '../../src/server/index.ts'

/** Where the test server is: a throw-away MySQL or MariaDB the suite may create databases on. */
export const HOST = process.env.BMA_TEST_HOST ?? '127.0.0.1'
export const PORT = Number(process.env.BMA_TEST_PORT ?? 3306)
export const ROOT: Credentials = {
  user: process.env.BMA_TEST_USER ?? 'root',
  password: process.env.BMA_TEST_PASSWORD ?? 'root',
}
/**
 * What every database of the suite is named after. Two runs against one server (two worktrees, two
 * jobs) must not share it: set BMA_DB_PREFIX to tell them apart.
 */
export const PREFIX = process.env.BMA_DB_PREFIX ?? 'bma_eng'
export const named = (suffix: string): string => `${PREFIX}_${suffix}`

export const SERVER: ServerConfig = { index: 1, engine: 'mysql', host: HOST, port: PORT }

export interface Harness {
  engine: Engine
  request(scope?: Scope): MysqlOpenRequest
  /** Runs fixture statements one by one, through an engine session of the server scope. */
  run(...statements: string[]): Promise<void>
  /** One session for the callback, released afterwards. */
  using<T>(scope: Scope, fn: (s: Session) => Promise<T>): Promise<T>
  mariadb(): Promise<boolean>
  versionInt(): Promise<number>
  close(): Promise<void>
}

export const dbScope = (database: string): Scope => ({
  level: 'namespace',
  path: [{ kind: 'database', name: database }],
})
export const dbRef = (database: string): ObjectRef => ref(1, ['database', database])
export const tableRef = (database: string, table: string, kind = 'table'): ObjectRef =>
  ref(1, ['database', database], [kind, table])

let logins = 0
export function harness(): Harness {
  const cfg = resolveConfig({
    blowfish_secret: 'test-secret-test-secret-test-secret!',
    DataDir: '',
    Servers: [{ host: HOST, port: PORT }],
  })
  const pools = new PoolManager(cfg, standaloneMysqlHost())
  const engine = createMysqlEngine(new MysqlConnector(pools))
  const session = `db-${process.pid}-${++logins}`
  const request = (scope: Scope = { level: 'server' }): MysqlOpenRequest => ({
    loginKey: loginKey(session, 1),
    server: SERVER,
    creds: ROOT,
    scope,
    log: { record: () => {} },
  })
  async function using<T>(scope: Scope, fn: (s: Session) => Promise<T>): Promise<T> {
    const s = await engine.connector.open(request(scope))
    try {
      return await fn(s)
    } finally {
      s.release()
    }
  }
  return {
    engine,
    request,
    using,
    run: (...statements) =>
      using({ level: 'server' }, async (s) => {
        for (const sql of statements) await connOf(s).query(sql, 'test.fixture')
      }),
    mariadb: () => using({ level: 'server' }, async (s) => s.identity.flavor === 'mariadb'),
    versionInt: () => using({ level: 'server' }, async (s) => s.identity.versionInt),
    close: () => engine.connector.closeAll(),
  }
}

export const q = backquote
export const lit = (text: string | null): string => (text === null ? 'NULL' : quoteString(text))

export async function collect(items: AsyncIterable<ResultItem>): Promise<ResultItem[]> {
  const out: ResultItem[] = []
  for await (const item of items) out.push(item)
  return out
}

// ── The conformance fixture in MySQL ───────────────────────────────────────────────────────────

/** The statements that create the neutral fixture in a database. */
export function fixtureStatements(database: string, fixture: FixtureDefinition): string[] {
  const out: string[] = []
  const at = (table: string) => `${q(database)}.${q(table)}`
  for (const c of fixture.containers) {
    const columns = c.fields.map((f) => {
      const type = f.rep === 'integer' ? 'INT' : f.long === true ? 'TEXT' : 'VARCHAR(190)'
      return `${q(f.name)} ${type} ${f.nullable ? 'NULL' : 'NOT NULL'}`
    })
    if (c.key !== null) columns.push(`PRIMARY KEY (${c.key.map((k) => q(k)).join(', ')})`)
    for (const r of c.references ?? []) {
      columns.push(
        `FOREIGN KEY (${r.fields.map((f) => q(f)).join(', ')}) REFERENCES ${at(r.container)} (${r.targetFields.map((f) => q(f)).join(', ')})`,
      )
    }
    out.push(
      `CREATE TABLE ${at(c.name)} (${columns.join(', ')}) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
    )
    if (c.records.length > 0) {
      out.push(
        `INSERT INTO ${at(c.name)} VALUES ${c.records.map((r) => `(${r.map(lit).join(', ')})`).join(', ')}`,
      )
    }
  }
  return out
}

const bytes = (...b: number[]): Cell => ({ b64: Buffer.from(b).toString('base64'), bytes: b.length })
const same = (...values: Cell[]): TypeSample[] => values.map((value) => ({ value }))

// Geometry as the server stores it: four bytes of SRID, then little-endian WKB.
const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n)
  return b
}
const f64 = (n: number) => {
  const b = Buffer.alloc(8)
  b.writeDoubleLE(n)
  return b
}
type Pt = readonly [number, number]
const wkbPoint = (p: Pt) => Buffer.concat([Buffer.from([1]), u32(1), f64(p[0]), f64(p[1])])
const pts = (line: readonly Pt[]) =>
  Buffer.concat([u32(line.length), ...line.map((p) => Buffer.concat([f64(p[0]), f64(p[1])]))])
const wkbLine = (line: readonly Pt[]) => Buffer.concat([Buffer.from([1]), u32(2), pts(line)])
const wkbPolygon = (rings: readonly (readonly Pt[])[]) =>
  Buffer.concat([Buffer.from([1]), u32(3), u32(rings.length), ...rings.map(pts)])
const wkbMulti = (type: number, parts: readonly Buffer[]) =>
  Buffer.concat([Buffer.from([1]), u32(type), u32(parts.length), ...parts])
const stored = (wkb: Buffer): Cell => {
  const b = Buffer.concat([u32(0), wkb])
  return { b64: b.toString('base64'), bytes: b.length }
}
/** A geometry sample: written in the stored form, and written as text and read in the stored form. */
const geo = (wkt: string, wkb: Buffer): TypeSample[] => [
  { value: stored(wkb) },
  { value: wkt, stored: stored(wkb) },
]
const RING: readonly Pt[] = [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 0],
]

interface TypedSpec {
  /** The column definition, when the listed name alone is not one. */
  ddl?: string
  samples: TypeSample[]
  operands?: TypedField['operands']
  /** Only this flavour's sample set differs. */
  mariadb?: TypeSample[]
}

const TEXTS = same('plain', 'tab\there', 'quo\'te "d" `b` \\ %_', 'ünï ☃ 𝄞', '')
const BLOBS = same(bytes(0, 1, 2, 255, 254, 39, 92), bytes(), bytes(65, 66, 67))
const PATTERN = { like: 'pl%', notLike: 'pl%', regex: '^pl', notRegex: '^pl' }

/** A column and its samples for every type the MySQL family's type catalogue lists. */
const TYPED: Readonly<Record<string, TypedSpec>> = {
  tinyint: { samples: same('-128', '127', '0') },
  smallint: { samples: same('-32768', '32767') },
  mediumint: { samples: same('-8388608', '8388607') },
  int: { samples: same('-2147483648', '2147483647', '0') },
  bigint: { samples: same('-9223372036854775808', '9223372036854775807', '9007199254740993') },
  decimal: {
    ddl: 'DECIMAL(65,30)',
    samples: [
      { value: '0.1', stored: '0.100000000000000000000000000000' },
      {
        value: '-12345678901234567890123456789012345.123456789012345678901234567891',
        stored: '-12345678901234567890123456789012345.123456789012345678901234567891',
      },
    ],
  },
  float: {
    samples: [
      { value: '1.5' },
      { value: '-0.25' },
      { value: '0.1', inexact: true },
      // the server prints a FLOAT with six significant digits: what it stores is 1234567.5
      { value: '1234567.5', stored: '1234570', inexact: true },
    ],
  },
  double: { samples: same('0.1', '-2.5', '1.7976931348623157e308') },
  real: { samples: same('0.30000000000000004', '5e-324') },
  // big-endian bytes; text of zeros and ones is a bit literal, any other number is the value
  bit: {
    ddl: 'BIT(12)',
    samples: [
      { value: bytes(0, 5) },
      { value: bytes(15, 255) },
      { value: '4095', stored: bytes(15, 255) },
      { value: '101', stored: bytes(0, 5) },
    ],
  },
  boolean: { samples: same('1', '0', '-7') },
  serial: { samples: same('9007199254740993') },
  date: { samples: same('2024-02-29', '1000-01-01', '9999-12-31') },
  datetime: { ddl: 'DATETIME(6)', samples: same('2024-02-29 23:59:59.123456', '1000-01-01 00:00:00.000000') },
  timestamp: { ddl: 'TIMESTAMP(6) NULL', samples: same('2024-02-29 12:00:00.000001') },
  time: { ddl: 'TIME(6)', samples: same('12:34:56.123456', '-838:59:59.000000', '838:59:59.000000') },
  year: { samples: same('2024', '1901', '2155') },
  char: { ddl: 'CHAR(40)', samples: same('plain', 'ünï ☃ 𝄞', 'q\'u"o`t\\e'), operands: PATTERN },
  varchar: { ddl: 'VARCHAR(190)', samples: TEXTS, operands: PATTERN },
  tinytext: { samples: TEXTS, operands: PATTERN },
  text: { samples: TEXTS, operands: PATTERN },
  mediumtext: { samples: TEXTS, operands: PATTERN },
  longtext: { samples: TEXTS, operands: PATTERN },
  binary: { ddl: 'BINARY(4)', samples: same(bytes(0, 255, 39, 92), bytes(65, 66, 67, 68)) },
  varbinary: { ddl: 'VARBINARY(32)', samples: BLOBS },
  tinyblob: { samples: BLOBS },
  blob: { samples: BLOBS },
  mediumblob: { samples: BLOBS },
  longblob: { samples: BLOBS },
  enum: { ddl: "ENUM('a','b','c d','it''s')", samples: same('a', 'c d', "it's") },
  set: { ddl: "SET('x','y','z')", samples: same('x,z', 'y', ''), operands: { hasMember: 'x' } },
  inet4: { samples: same('192.168.0.1', '0.0.0.0', '255.255.255.255') },
  inet6: { samples: same('::1', '2001:db8::ff00:42:8329', '::ffff:192.0.2.1') },
  uuid: { samples: same('123e4567-e89b-12d3-a456-426614174000', 'ffffffff-ffff-ffff-ffff-ffffffffffff') },
  json: {
    samples: same('{"a": 1, "b": [true, null, "ü"]}', '[1, 2.5, "x"]', '"text"', 'null'),
    operands: { jsonContains: '{"a": 1}', hasMember: '1' },
  },
  geometry: { samples: geo('POINT(1 2)', wkbPoint([1, 2])) },
  point: { samples: geo('POINT(-1.5 2.25)', wkbPoint([-1.5, 2.25])) },
  linestring: {
    samples: geo(
      'LINESTRING(0 0,1 1,2 0)',
      wkbLine([
        [0, 0],
        [1, 1],
        [2, 0],
      ]),
    ),
  },
  polygon: { samples: geo('POLYGON((0 0,4 0,4 4,0 0))', wkbPolygon([RING])) },
  multipoint: {
    samples: geo('MULTIPOINT(1 2,3 4)', wkbMulti(4, [wkbPoint([1, 2]), wkbPoint([3, 4])])),
  },
  multilinestring: {
    samples: geo(
      'MULTILINESTRING((0 0,1 1),(2 2,3 3))',
      wkbMulti(5, [
        wkbLine([
          [0, 0],
          [1, 1],
        ]),
        wkbLine([
          [2, 2],
          [3, 3],
        ]),
      ]),
    ),
  },
  multipolygon: {
    samples: geo('MULTIPOLYGON(((0 0,4 0,4 4,0 0)))', wkbMulti(6, [wkbPolygon([RING])])),
  },
  geometrycollection: {
    samples: geo(
      'GEOMETRYCOLLECTION(POINT(1 2),LINESTRING(0 0,1 1))',
      wkbMulti(7, [
        wkbPoint([1, 2]),
        wkbLine([
          [0, 0],
          [1, 1],
        ]),
      ]),
    ),
  },
  vector: {
    ddl: 'VECTOR(3)',
    samples: same({ b64: Buffer.from(new Float32Array([1, 2, 3]).buffer).toString('base64'), bytes: 12 }),
  },
}

/** The typed container of the conformance suite: one column per listed type. */
export function typedFixture(
  database: string,
  listed: readonly string[],
): { statements: string[]; fixture: TypedFixture } {
  const table = 'typed'
  const fields: TypedField[] = []
  const skipped: { listed: string; reason: string }[] = []
  const columns = ['`k` INT NOT NULL PRIMARY KEY']
  for (const type of listed) {
    const spec = TYPED[type]
    if (spec === undefined) {
      skipped.push({ listed: type, reason: 'the suite has no samples for this type' })
      continue
    }
    const field = `c_${type}`
    const ddl = spec.ddl ?? type.toUpperCase()
    columns.push(`${q(field)} ${ddl}${type === 'serial' || /NULL$/.test(ddl) ? '' : ' NULL'}`)
    fields.push({
      field,
      listed: type,
      samples: spec.samples,
      ...(spec.operands !== undefined ? { operands: spec.operands } : {}),
    })
  }
  return {
    statements: [
      `DROP TABLE IF EXISTS ${q(database)}.${q(table)}`,
      `CREATE TABLE ${q(database)}.${q(table)} (${columns.join(', ')}) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
    ],
    fixture: { container: tableRef(database, table), key: 'k', fields, skipped },
  }
}

/** The harness the conformance suite of `@bettermyadmin/engine-api/conformance` runs on. */
export function conformanceTarget(database: string): ConformanceTarget {
  const h = harness()
  return {
    engine: h.engine,
    request: (scope) => h.request(scope),
    wrongCredentials: { user: named('nobody'), password: 'not-the-password' },
    async load(fixture): Promise<LoadedFixture> {
      await h.run(
        `DROP DATABASE IF EXISTS ${q(database)}`,
        `CREATE DATABASE ${q(database)} DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`,
        ...fixtureStatements(database, fixture),
      )
      return {
        namespace: dbRef(database),
        containers: Object.fromEntries(fixture.containers.map((c) => [c.name, tableRef(database, c.name)])),
      }
    },
    async loadTyped(listed): Promise<TypedFixture> {
      const { statements, fixture } = typedFixture(database, listed)
      await h.run(...statements)
      return fixture
    },
    unload: () => h.run(`DROP DATABASE IF EXISTS ${q(database)}`),
    native: {
      language: MYSQL_SQL,
      selectOne: 'SELECT 1',
      syntaxError: 'SELEC 1',
      failsOnLine: { text: 'SELECT 1,\n  2,\n  FROM nowhere', line: 3 },
      // a killed SLEEP that is the whole statement returns 1 without an error; as a condition it fails
      slow: 'SELECT 1 FROM `items` WHERE SLEEP(20)',
      rawFilter: '`qty` > 250',
      removeTags: 'DELETE FROM `tags`',
    },
  }
}
