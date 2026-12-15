import { existsSync } from 'node:fs'
import type { ResultItem } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SQLITE_SQL, createSqliteEngine } from '../../src/server/index.ts'
import { collect, inDatabase, request, run, script, serverOf, workspace } from './support.ts'

/**
 * `ExecuteOptions.readOnly` on SQLite: `query_only` for the statement, and a refusal of the
 * statements that setting does not cover.
 */
const ws = workspace('read-only')
const DB = 'ro.db'
const SERVER = serverOf(ws.root)
const engine = createSqliteEngine()

let s: Session
const ro = (text: string) => collect(s.execute({ language: SQLITE_SQL, text }, { readOnly: true }))
const errorOf = (items: ResultItem[]) => {
  const last = items[items.length - 1]
  return last?.kind === 'error' ? last.error : null
}
const value = async (text: string) => (await run(s, text)).rows[0]?.[0]

beforeAll(async () => {
  script(
    ws.path(DB),
    'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)',
    "INSERT INTO t VALUES (1, 'a'), (2, 'b')",
  )
  s = await engine.connector.open(request(SERVER, inDatabase(DB)))
})

afterAll(async () => {
  s?.release()
  await engine.connector.closeAll()
  ws.cleanup()
})

describe('a read-only statement', () => {
  it('reads and leaves the connection writable for the next', async () => {
    const items = await ro('SELECT v FROM t ORDER BY id')
    expect(items.flatMap((i) => (i.kind === 'rows' ? i.rows : []))).toEqual([['a'], ['b']])
    expect(await value('PRAGMA query_only')).toBe('0')
    expect(s.transaction).toBe('idle')
  })

  it.each([
    ['an insert', "INSERT INTO t VALUES (3, 'c')"],
    ['a delete', 'DELETE FROM t'],
    ['a table', 'CREATE TABLE made (a)'],
    ['a temporary table', 'CREATE TEMP TABLE made (a)'],
    ['a drop', 'DROP TABLE t'],
    ['a header field', 'PRAGMA user_version = 7'],
    ['the journal mode', 'PRAGMA journal_mode = WAL'],
    ['the setting itself', 'PRAGMA query_only = OFF'],
    ['a pragma with an argument that writes', 'PRAGMA wal_checkpoint(TRUNCATE)'],
    ['VACUUM', 'VACUUM'],
    ['VACUUM INTO', `VACUUM INTO '${ws.path('copy.db')}'`],
    ['ATTACH', `ATTACH '${DB}' AS other`],
    // explained, a PRAGMA is set all the same: SQLite acts on it while compiling it
    ['an explained setting', 'EXPLAIN PRAGMA foreign_keys = OFF'],
    ['a planned setting', 'EXPLAIN QUERY PLAN PRAGMA query_only = OFF'],
    ['ANALYZE', 'ANALYZE'],
  ])('refuses %s as a permission error', async (_what, text) => {
    expect(errorOf(await ro(text))?.kind).toBe('permission')
    expect(await value('SELECT count(*) FROM t')).toBe('2')
    expect(await value('PRAGMA query_only')).toBe('0')
    expect(await value('PRAGMA journal_mode')).toBe('delete')
    expect(await value('PRAGMA user_version')).toBe('0')
    expect(existsSync(ws.path('copy.db'))).toBe(false)
  })

  it('takes one statement and leaves no transaction', async () => {
    for (const text of ['SELECT 1; DELETE FROM t', '']) {
      expect((await ro(text)).map((i) => i.kind)).toEqual(['error'])
    }
    await ro('BEGIN')
    expect(s.transaction).toBe('idle')
    expect(await value('SELECT count(*) FROM t')).toBe('2')
  })

  it('reads pragmas that only read', async () => {
    expect(errorOf(await ro('PRAGMA table_info(t)'))).toBeNull()
    expect(errorOf(await ro('PRAGMA journal_mode'))).toBeNull()
  })

  it('is refused inside a transaction', async () => {
    const d = await engine.connector.openDedicated(request(SERVER, inDatabase(DB)))
    try {
      await run(d, 'BEGIN')
      const items = await collect(
        d.execute({ language: SQLITE_SQL, text: 'DELETE FROM t' }, { readOnly: true }),
      )
      expect(items.map((i) => i.kind)).toEqual(['error'])
      expect(d.transaction).toBe('open')
    } finally {
      d.destroy()
    }
  })
})
