import { descriptorIssues } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { SQLITE_VALUE_TAGS, sqliteDescriptor } from '../src/descriptor/index.ts'
import { MIN_NODE, nodeIsRecentEnough } from '../src/server/conn.ts'
import { SqliteEngineError, kindOfSqliteError, normaliseSqliteError } from '../src/server/errors.ts'
import {
  affinityOf,
  createSqliteTypeCatalog,
  specOfValues,
  sqliteSpecOf,
  sqliteTypeInfo,
} from '../src/server/types.ts'
import { bindOf, cellOf, classOf, sqliteRealText } from '../src/server/values.ts'

describe('descriptor', () => {
  it('is a valid descriptor of an engine without accounts or a port', () => {
    expect(descriptorIssues(sqliteDescriptor)).toEqual([])
    expect(sqliteDescriptor.authentication).toBe('none')
    expect(sqliteDescriptor.defaultPort).toBe(0)
    expect(sqliteDescriptor.rootAccounts ?? []).toEqual([])
  })

  it('says that stopping a statement can cost the session', () => {
    expect(sqliteDescriptor.cancel).toBe('session')
    expect(descriptorIssues({ ...sqliteDescriptor, cancel: 'never' as 'session' })).toEqual([
      'cancel must be "statement" or "session"',
    ])
  })

  it('has the two lists of what may be opened as settings', () => {
    const byKey = new Map(sqliteDescriptor.connectionSettings.map((s) => [s.name, s]))
    for (const key of ['sqlite_files', 'sqlite_directories']) {
      const spec = byKey.get(key)
      expect(spec?.type).toBe('list')
      if (spec?.type === 'list') expect(spec.item.map((i) => i.name)).toContain('read_only')
    }
  })
})

describe('affinity', () => {
  it.each([
    ['INTEGER', 'INTEGER'],
    ['BIGINT UNSIGNED', 'INTEGER'],
    ['CHARINT', 'INTEGER'],
    ['VARCHAR(20)', 'TEXT'],
    ['CLOB', 'TEXT'],
    ['', 'BLOB'],
    ['BLOB', 'BLOB'],
    ['DOUBLE PRECISION', 'REAL'],
    ['FLOAT', 'REAL'],
    ['DECIMAL(10,2)', 'NUMERIC'],
    ['BOOLEAN', 'NUMERIC'],
    ['DATETIME', 'NUMERIC'],
    // SQLite's own example of a surprising name
    ['STRING', 'NUMERIC'],
    ['FLOATING POINT', 'INTEGER'],
  ])('of %j is %s', (declared, affinity) => {
    expect(affinityOf(declared)).toBe(affinity)
  })
})

describe('types', () => {
  it('reads a declared type by its affinity and its name', () => {
    expect(sqliteSpecOf('INT').rep).toBe('integer')
    expect(sqliteSpecOf('varchar(10)').rep).toBe('text')
    expect(sqliteSpecOf('BOOLEAN').rep).toBe('boolean')
    expect(sqliteSpecOf('DATETIME').rep).toBe('timestamp')
    expect(sqliteSpecOf('JSON').rep).toBe('json')
    expect(sqliteSpecOf('double').rep).toBe('float')
    expect(sqliteSpecOf('BLOB').rep).toBe('bytes')
  })

  it('reads the columns of a result by their values', () => {
    expect(specOfValues(new Set(['integer'])).rep).toBe('integer')
    expect(specOfValues(new Set(['integer', 'real'])).rep).toBe('decimal')
    expect(specOfValues(new Set(['text', 'integer'])).rep).toBe('opaque')
  })

  it('lists types with the tags a value of another kind carries', async () => {
    const groups = await createSqliteTypeCatalog().list({} as never, { server: 1, path: [] })
    const names = groups.flatMap((g) => g.types.map((t) => t.nativeType))
    expect(names).toEqual(expect.arrayContaining(['INTEGER', 'REAL', 'TEXT', 'BLOB', 'NUMERIC', 'ANY']))
    expect(sqliteTypeInfo('INTEGER').valueTags).toEqual(expect.arrayContaining(['real', 'text']))
    for (const tag of sqliteTypeInfo('TEXT').valueTags ?? []) expect(SQLITE_VALUE_TAGS).toContain(tag)
  })
})

describe('values', () => {
  it('prints a real so that it reads back and is not taken for a whole number', () => {
    expect(sqliteRealText(1)).toBe('1.0')
    expect(sqliteRealText(-0)).toBe('-0.0')
    expect(sqliteRealText(0.1 + 0.2)).toBe('0.30000000000000004')
    expect(sqliteRealText(1e21)).toBe('1e+21')
    expect(sqliteRealText(5e-324)).toBe('5e-324')
    expect(sqliteRealText(Number.POSITIVE_INFINITY)).toBe('Inf')
    expect(sqliteRealText(Number.NEGATIVE_INFINITY)).toBe('-Inf')
    for (const n of [1.5, 1e300, 123456789.125, 2 ** 63]) expect(Number(sqliteRealText(n))).toBe(n)
  })

  it('shows a value of the expected class plain and any other with its class', () => {
    expect(cellOf(12n, ['integer'])).toBe('12')
    expect(cellOf(12n, ['text'])).toEqual({ t: 'integer', v: '12' })
    expect(cellOf('12', ['integer'])).toEqual({ t: 'text', v: '12' })
    expect(cellOf(1.5, ['integer', 'real'])).toBe('1.5')
    expect(cellOf(null, ['integer'])).toBeNull()
    expect(cellOf(new Uint8Array([1, 2]), ['text'])).toEqual({ b64: 'AQI=', bytes: 2 })
    expect(classOf(1n)).toBe('integer')
    expect(classOf(1)).toBe('real')
    expect(classOf(null)).toBeNull()
  })

  it('binds plain text as text and a tagged cell as what it says', () => {
    expect(bindOf('12')).toBe('12')
    expect(bindOf({ t: 'integer', v: '9223372036854775807' })).toBe(9223372036854775807n)
    expect(bindOf({ t: 'real', v: '2' })).toBe(2)
    expect(bindOf({ t: 'real', v: '-inf' })).toBe(Number.NEGATIVE_INFINITY)
    expect(bindOf({ t: 'text', v: '' })).toBe('')
    expect(bindOf(null)).toBeNull()
    expect(bindOf({ b64: 'AQI=', bytes: 2 })).toEqual(new Uint8Array([1, 2]))
    expect(bindOf('TRUE', sqliteSpecOf('BOOLEAN'))).toBe(1n)
    expect(bindOf('false', sqliteSpecOf('BOOLEAN'))).toBe(0n)
    expect(bindOf('true', sqliteSpecOf('TEXT'))).toBe('true')
  })

  it('refuses a tagged cell that is not what its tag says', () => {
    for (const cell of [
      { t: 'integer', v: '1.5' },
      { t: 'integer', v: '9223372036854775808' },
      { t: 'real', v: 'abc' },
      { t: 'date', v: '2024-01-01' },
    ])
      expect(() => bindOf(cell)).toThrow(SqliteEngineError)
  })
})

describe('errors', () => {
  it.each([
    [5, 'database is locked', 'busy'],
    [6, 'database table is locked', 'busy'],
    [261, 'database is locked', 'busy'],
    [517, 'database is locked', 'busy'],
    [19, 'UNIQUE constraint failed: t.a', 'constraint'],
    [1555, 'UNIQUE constraint failed: t.a', 'constraint'],
    [787, 'FOREIGN KEY constraint failed', 'constraint'],
    [3091, 'cannot store TEXT value in INT column t.n', 'invalid-value'],
    [8, 'attempt to write a readonly database', 'permission'],
    [23, 'not authorized', 'permission'],
    [9, 'interrupted', 'cancelled'],
    [14, 'unable to open database file', 'connection'],
    [1, 'near "SELEC": syntax error', 'syntax'],
    [1, 'incomplete input', 'syntax'],
    [1, 'no such table: nobody', 'not-found'],
    [1, 'no such column: x', 'not-found'],
    [1, 'table t already exists', 'conflict'],
    [1, 'not authorized', 'permission'],
    [20, 'datatype mismatch', 'invalid-value'],
    [11, 'database disk image is malformed', 'other'],
  ])('code %i "%s" is %s', (code, message, kind) => {
    expect(kindOfSqliteError(code, message)).toBe(kind)
  })

  it('normalises its own errors and nothing else', () => {
    const e = normaliseSqliteError(new SqliteEngineError('busy', 'database is locked'), 'UPDATE t SET x = 1')
    expect(e).toMatchObject({
      engine: 'sqlite',
      kind: 'busy',
      message: 'database is locked',
      statement: 'UPDATE t SET x = 1',
    })
    expect(normaliseSqliteError(new TypeError('x'))).toBeNull()
  })
})

describe('the Node that runs it', () => {
  it('must have what the connection process needs', () => {
    expect(nodeIsRecentEnough(`${MIN_NODE[0]}.${MIN_NODE[1]}.0`)).toBe(true)
    expect(nodeIsRecentEnough('22.15.9')).toBe(false)
    // 22.16 to 22.19 have node:sqlite but do not bind values to ?1, ?2
    expect(nodeIsRecentEnough('22.19.0')).toBe(false)
    expect(nodeIsRecentEnough('22.20.0')).toBe(true)
    expect(nodeIsRecentEnough('24.1.0')).toBe(true)
    expect(nodeIsRecentEnough('20.19.0')).toBe(false)
    expect(nodeIsRecentEnough()).toBe(true)
  })
})
