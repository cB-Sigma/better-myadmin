import { DatabaseSync } from 'node:sqlite'
import { type Cell, type ObjectRef, ref } from '@bettermyadmin/engine-api'
import {
  type ConformanceTarget,
  type FixtureDefinition,
  type TypeSample,
  type TypedField,
  engineConformance,
} from '@bettermyadmin/engine-api/conformance'
import { quoteSqliteName, quoteSqliteStringOrNull } from '@bettermyadmin/sqlite-sql'
import { SQLITE_SQL, createSqliteEngine } from '../../src/server/index.ts'
import { request, serverOf, workspace } from './support.ts'

/**
 * The engine boundary's conformance suite against a database file: the neutral fixture as SQLite
 * definitions, and samples for every type the type catalogue lists, with what a column of each
 * type makes of a value that is not of its own kind.
 */
const ws = workspace('conformance')
const DB = 'conformance.db'
const OTHER = 'other.db'
const SERVER = serverOf(ws.root)
const tableRef = (name: string): ObjectRef => ref(1, ['database', DB], ['schema', 'main'], ['table', name])

function exec(...statements: string[]): void {
  const db = new DatabaseSync(ws.path(DB))
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    for (const sql of statements) db.exec(sql)
  } finally {
    db.close()
  }
}

function fixtureStatements(fixture: FixtureDefinition): string[] {
  const out = [...fixture.containers].reverse().map((c) => `DROP TABLE IF EXISTS ${quoteSqliteName(c.name)}`)
  for (const c of fixture.containers) {
    // INT, not INTEGER: an INTEGER PRIMARY KEY is the rowid and SQLite numbers it, which the
    // fixture's key (a value the caller gives) is not
    const columns = c.fields.map(
      (f) =>
        `${quoteSqliteName(f.name)} ${f.rep === 'integer' ? 'INT' : 'TEXT'}${f.nullable ? '' : ' NOT NULL'}`,
    )
    if (c.key !== null) columns.push(`PRIMARY KEY (${c.key.map((k) => quoteSqliteName(k)).join(', ')})`)
    for (const r of c.references ?? [])
      columns.push(
        `FOREIGN KEY (${r.fields.map((f) => quoteSqliteName(f)).join(', ')}) REFERENCES ${quoteSqliteName(r.container)} (${r.targetFields.map((f) => quoteSqliteName(f)).join(', ')})`,
      )
    out.push(`CREATE TABLE ${quoteSqliteName(c.name)} (${columns.join(', ')})`)
    if (c.records.length > 0)
      out.push(
        `INSERT INTO ${quoteSqliteName(c.name)} VALUES ${c.records.map((r) => `(${r.map(quoteSqliteStringOrNull).join(', ')})`).join(', ')}`,
      )
  }
  return out
}

const bytes = (...b: number[]): Cell => ({ b64: Buffer.from(b).toString('base64'), bytes: b.length })
const same = (...values: Cell[]): TypeSample[] => values.map((value) => ({ value }))
const stored = (value: Cell, s: Cell): TypeSample => ({ value, stored: s })
const tag = (t: string, v: string): Cell => ({ t, v })

interface TypedSpec {
  samples: TypeSample[]
  operands?: TypedField['operands']
}

const PATTERN = { like: 'pl%', notLike: 'pl%', contains: 'la', startsWith: 'pl', endsWith: 'in' }

const TYPED: Readonly<Record<string, TypedSpec>> = {
  INTEGER: {
    samples: [
      ...same('0', '-9223372036854775808', '9223372036854775807', '9007199254740993'),
      // the column takes anything: a fraction stays one, text that is no number stays text
      stored('1.5', tag('real', '1.5')),
      stored('abc', tag('text', 'abc')),
      stored(tag('text', '12'), '12'),
    ],
  },
  REAL: {
    samples: [
      ...same('1.5', '0.1', '-0.25', '0.30000000000000004', '1.7976931348623157e+308', '5e-324'),
      stored('2', '2.0'),
      stored(tag('integer', '7'), '7.0'),
      stored('abc', tag('text', 'abc')),
    ],
  },
  NUMERIC: {
    samples: [
      ...same('12', '1.5', '-9223372036854775808'),
      stored('1.10', '1.1'),
      stored('abc', tag('text', 'abc')),
    ],
  },
  BOOLEAN: { samples: [...same('1', '0'), stored('true', '1'), stored('FALSE', '0')] },
  TEXT: {
    samples: [
      ...same('plain', 'tab\there', 'quo\'te "d" \\ %_', 'ünï ☃ 𝄞', '', '12'),
      // a number given to a TEXT column is kept as its text
      stored(tag('integer', '5'), '5'),
    ],
    operands: PATTERN,
  },
  JSON: { samples: same('{"a": [1, 2], "b": "x"}', '[]') },
  DATE: {
    samples: [
      ...same('2024-02-29', '0001-01-01'),
      stored(tag('integer', '1709164800'), tag('integer', '1709164800')),
    ],
  },
  TIME: { samples: same('12:34:56', '23:59:59.999') },
  DATETIME: { samples: same('2024-02-29 23:59:59', '2024-02-29T23:59:59.123Z') },
  BLOB: {
    samples: [
      ...same(bytes(0, 1, 2, 255, 254, 39, 92), bytes(), bytes(65, 66, 67)),
      // a column without an affinity keeps a value as it is given
      ...same('text in a blob column', tag('integer', '5'), tag('real', '1.5')),
    ],
  },
  ANY: {
    samples: same('plain', tag('integer', '5'), tag('real', '1.5'), bytes(1, 2, 3), ''),
    operands: PATTERN,
  },
}

function target(): ConformanceTarget {
  return {
    engine: createSqliteEngine(),
    request: (scope) => request(SERVER, scope, `conformance-${process.pid}`),
    // no `wrongCredentials`: the engine has no accounts
    async load(fixture) {
      exec('PRAGMA foreign_keys = OFF', 'DROP TABLE IF EXISTS typed', ...fixtureStatements(fixture))
      return {
        namespace: ref(1, ['database', DB], ['schema', 'main']),
        containers: Object.fromEntries(fixture.containers.map((c) => [c.name, tableRef(c.name)])),
        // a second file of the same directory, for a copy into another database
        otherDatabase: ref(1, ['database', OTHER]),
      }
    },
    async loadTyped(listed) {
      const fields: TypedField[] = []
      const skipped: { listed: string; reason: string }[] = []
      const columns = ['k INT NOT NULL PRIMARY KEY']
      for (const type of listed) {
        const spec = TYPED[type]
        if (spec === undefined) {
          skipped.push({ listed: type, reason: 'no samples' })
          continue
        }
        const field = `c_${type.toLowerCase()}`
        columns.push(`${quoteSqliteName(field)} ${type}`)
        fields.push({
          field,
          listed: type,
          samples: spec.samples,
          ...(spec.operands ? { operands: spec.operands } : {}),
        })
      }
      exec('DROP TABLE IF EXISTS typed', `CREATE TABLE typed (${columns.join(', ')})`)
      return { container: tableRef('typed'), key: 'k', fields, skipped }
    },
    async unload() {
      ws.cleanup()
    },
    native: {
      language: SQLITE_SQL,
      selectOne: 'SELECT 1',
      syntaxError: 'SELEC 1',
      // one step that never ends by itself: counting an endless recursion
      slow: 'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n',
      rawFilter: '"qty" > 250',
      // SQLite names no place in an error
      echo: { text: 'SELECT ?', bytes: 'SELECT ?' },
      changing: (items) => {
        const name = quoteSqliteName(items.path[2]?.name ?? '')
        return [
          { text: `INSERT INTO ${name} (id) VALUES (999)`, effect: 'data' },
          { text: `REPLACE INTO main.${name} (id) VALUES (999)`, effect: 'data' },
          {
            text: `WITH x(n) AS (SELECT 1) UPDATE OR IGNORE ${name} SET qty = 1 WHERE id IN (SELECT n FROM x)`,
            effect: 'data',
          },
          { text: `DELETE FROM ${name}`, effect: 'data' },
          { text: `ALTER TABLE ${name} ADD COLUMN extra INT`, effect: 'structure' },
          { text: `CREATE UNIQUE INDEX IF NOT EXISTS items_qty ON ${name} (qty)`, effect: 'structure' },
          { text: `CREATE TRIGGER items_t AFTER INSERT ON ${name} BEGIN SELECT 1; END`, effect: 'structure' },
          { text: `DROP TABLE IF EXISTS "main".${name}`, effect: 'structure' },
        ]
      },
      removeTags: 'DELETE FROM "tags"',
      readThenRemove: 'SELECT 1; DELETE FROM "tags"',
    },
  }
}

/** Tests of the suite the engine does not pass, each with what it does instead. None. */
const VIOLATIONS: Record<string, string> = {}

engineConformance(
  'sqlite',
  async () => {
    exec('PRAGMA journal_mode = WAL')
    const other = new DatabaseSync(ws.path(OTHER))
    other.exec('PRAGMA user_version = 1')
    other.close()
    return target()
  },
  { violations: VIOLATIONS },
)
