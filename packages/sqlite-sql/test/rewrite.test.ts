import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sqliteCountQuery, withSqliteOrder, withSqliteRowLimit } from '../src/index.ts'

describe('row limit, order and count', () => {
  let db: DatabaseSync
  beforeAll(() => {
    db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE t(a, "b c"); INSERT INTO t VALUES (1, 5), (2, 4), (3, 3), (4, 2), (5, 1)')
  })
  afterAll(() => db.close())
  const rows = (sql: string | null) => {
    if (sql === null) throw new Error('no query')
    return db
      .prepare(sql)
      .all()
      .map((row) => Object.values(row))
  }

  it('limits a query SQLite then runs', () => {
    for (const sql of [
      'SELECT a FROM t ORDER BY a',
      'SELECT a FROM t ORDER BY a -- trailing comment',
      'SELECT a FROM t ORDER BY a;',
      'WITH x AS (SELECT a FROM t ORDER BY a LIMIT 4) SELECT a FROM x ORDER BY a',
      'SELECT a FROM t UNION ALL SELECT a + 10 FROM t ORDER BY 1',
      'VALUES (1), (2), (3), (4)',
    ])
      expect(rows(withSqliteRowLimit(sql, 2, 1)), sql).toEqual([[2], [3]])
    // the limited query still names where its columns come from
    const limited = db.prepare(withSqliteRowLimit('SELECT a, "b c" FROM t', 1) as string) as unknown as {
      columns(): unknown[]
    }
    expect(limited.columns()[1]).toMatchObject({
      column: 'b c',
      table: 't',
    })
  })

  it('leaves alone what is no single unlimited query', () => {
    expect(withSqliteRowLimit('SELECT a FROM t LIMIT 3', 2)).toBeNull()
    expect(withSqliteRowLimit('SELECT 1; SELECT 2', 2)).toBeNull()
    expect(withSqliteRowLimit('DELETE FROM t RETURNING a', 2)).toBeNull()
    expect(withSqliteRowLimit('PRAGMA table_info(t)', 2)).toBeNull()
    expect(withSqliteRowLimit("SELECT 'open", 2)).toBeNull()
    expect(withSqliteRowLimit('SELECT 1 /* open', 2)).toBeNull()
    expect(withSqliteRowLimit('SELECT 1', -1)).toBeNull()
    expect(withSqliteRowLimit('SELECT 1', 1.5)).toBeNull()
    expect(withSqliteRowLimit('', 1)).toBeNull()
  })

  it('orders by result columns, replacing the order of the query', () => {
    expect(rows(withSqliteOrder('SELECT a FROM t', [{ column: 'a', dir: 'desc' }]))[0]).toEqual([5])
    expect(
      rows(withSqliteOrder('SELECT a, "b c" FROM t ORDER BY a DESC', [{ column: 'b c', dir: 'asc' }]))[0],
    ).toEqual([5, 1])
    expect(
      rows(
        withSqliteOrder('SELECT a, (SELECT max(a) FROM t ORDER BY 1) m FROM t ORDER BY a -- c', [
          { column: 'a', dir: 'desc' },
        ]),
      )[0],
    ).toEqual([5, 5])
    expect(withSqliteOrder('SELECT a FROM t', [])).toBe('SELECT a FROM t')
    expect(withSqliteOrder('SELECT a FROM t LIMIT 1', [{ column: 'a', dir: 'asc' }])).toBeNull()
    expect(withSqliteOrder('VALUES (1)', [{ column: 'column1', dir: 'asc' }])).toBeNull()
  })

  it('counts the rows of a query', () => {
    expect(rows(sqliteCountQuery('SELECT a FROM t WHERE a > 2 -- c'))).toEqual([[3]])
    expect(rows(sqliteCountQuery('SELECT a FROM t LIMIT 2;'))).toEqual([[2]])
    expect(rows(sqliteCountQuery('VALUES (1), (2)'))).toEqual([[2]])
    expect(sqliteCountQuery('UPDATE t SET a = 1')).toBeNull()
  })
})
