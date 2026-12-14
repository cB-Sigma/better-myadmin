import { describe, expect, it } from 'vitest'
import { countQuery, withOrder, withRowLimit } from '../src/index.ts'

describe('withRowLimit', () => {
  it('adds an empty order and the page to a query without an order', () => {
    expect(withRowLimit('SELECT a FROM t', 10)).toBe(
      'SELECT a FROM t\nORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY',
    )
    expect(withRowLimit('SELECT a FROM t WHERE b = 1;', 10, 20)).toBe(
      'SELECT a FROM t WHERE b = 1\nORDER BY (SELECT NULL) OFFSET 20 ROWS FETCH NEXT 10 ROWS ONLY;',
    )
  })

  it('adds the page after an order the query has', () => {
    expect(withRowLimit('SELECT a FROM t ORDER BY a DESC', 5, 5)).toBe(
      'SELECT a FROM t ORDER BY a DESC\nOFFSET 5 ROWS FETCH NEXT 5 ROWS ONLY',
    )
    expect(withRowLimit('SELECT DISTINCT a FROM t ORDER BY a', 5)).toBe(
      'SELECT DISTINCT a FROM t ORDER BY a\nOFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY',
    )
    expect(withRowLimit('SELECT 1 AS a UNION SELECT 2 ORDER BY a', 5)).toBe(
      'SELECT 1 AS a UNION SELECT 2 ORDER BY a\nOFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY',
    )
  })

  it('puts the page before OPTION and keeps a comment after the query', () => {
    expect(withRowLimit('SELECT a FROM t ORDER BY a OPTION (RECOMPILE)', 5)).toBe(
      'SELECT a FROM t ORDER BY a\nOFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY OPTION (RECOMPILE)',
    )
    expect(withRowLimit('SELECT a FROM t -- all of them', 5)).toBe(
      'SELECT a FROM t\nORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY -- all of them',
    )
    expect(withRowLimit('SELECT a FROM t -- all\n;', 5)).toBe(
      'SELECT a FROM t\nORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY -- all\n;',
    )
  })

  it('limits the main query of a common table expression', () => {
    expect(withRowLimit('WITH x AS (SELECT 1 AS a) SELECT a FROM x', 3)).toBe(
      'WITH x AS (SELECT 1 AS a) SELECT a FROM x\nORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 3 ROWS ONLY',
    )
  })

  it('answers null for what it cannot limit without changing it', () => {
    for (const text of [
      'SELECT TOP (5) a FROM t',
      'SELECT a FROM t ORDER BY a OFFSET 5 ROWS',
      'SELECT DISTINCT a FROM t',
      'SELECT 1 UNION SELECT 2',
      'SELECT a INTO #x FROM t',
      'SELECT a FROM t FOR XML AUTO',
      'SELECT 1 SELECT 2',
      'SELECT 1; SELECT 2',
      'UPDATE t SET a = 1',
      'EXEC p',
      'sp_who',
      'DECLARE @x int = 1 SELECT @x',
      "SELECT 'open",
      '',
    ]) {
      expect(withRowLimit(text, 10), text).toBeNull()
    }
    expect(withRowLimit('SELECT 1', 0)).toBeNull()
    expect(withRowLimit('SELECT 1', 1.5)).toBeNull()
    expect(withRowLimit('SELECT 1', 1, -1)).toBeNull()
  })
})

describe('a query that draws from a sequence', () => {
  it('is neither limited, ordered nor counted: NEXT VALUE FOR takes none of them', () => {
    for (const text of [
      'SELECT NEXT VALUE FOR shop.ticket',
      'SELECT NEXT VALUE FOR [shop].[ticket] AS n;',
      'SELECT a, NEXT VALUE FOR s OVER (ORDER BY a) FROM t',
      'SELECT a FROM t WHERE a < (SELECT NEXT VALUE FOR s)',
    ]) {
      expect(withRowLimit(text, 10)).toBeNull()
      expect(withOrder(text, [{ column: 'a', dir: 'asc' }])).toBeNull()
      expect(countQuery(text)).toBeNull()
    }
    // a column or a table named next is not a sequence
    expect(withRowLimit('SELECT next FROM t', 10)).not.toBeNull()
  })
})

describe('withOrder', () => {
  it('adds an order, or replaces the one of the query', () => {
    expect(withOrder('SELECT a, b FROM t', [{ column: 'b', dir: 'desc' }])).toBe(
      'SELECT a, b FROM t\nORDER BY [b] DESC',
    )
    expect(
      withOrder('SELECT a, b FROM t ORDER BY a, b DESC OPTION (RECOMPILE);', [
        { column: 'b]c', dir: 'asc' },
        { column: 'a', dir: 'desc' },
      ]),
    ).toBe('SELECT a, b FROM t\nORDER BY [b]]c] ASC, [a] DESC OPTION (RECOMPILE);')
    expect(withOrder('SELECT a FROM t', [])).toBe('SELECT a FROM t')
  })

  it('can be limited afterwards', () => {
    const sorted = withOrder('SELECT DISTINCT a FROM t', [{ column: 'a', dir: 'asc' }]) as string
    expect(withRowLimit(sorted, 5)).toBe(
      'SELECT DISTINCT a FROM t\nORDER BY [a] ASC\nOFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY',
    )
  })

  it('answers null where the order decides which rows there are', () => {
    expect(withOrder('SELECT TOP (5) a FROM t ORDER BY a', [{ column: 'a', dir: 'desc' }])).toBeNull()
    expect(withOrder('UPDATE t SET a = 1', [{ column: 'a', dir: 'desc' }])).toBeNull()
  })
})

describe('countQuery', () => {
  it('counts the rows of a query, its order left out', () => {
    expect(countQuery('SELECT a FROM t WHERE b = 1 ORDER BY a;')).toBe(
      'SELECT COUNT_BIG(*) FROM (\nSELECT a FROM t WHERE b = 1\n) AS bma_count',
    )
    expect(countQuery('SELECT 1 AS a UNION ALL SELECT 2')).toBe(
      'SELECT COUNT_BIG(*) FROM (\nSELECT 1 AS a UNION ALL SELECT 2\n) AS bma_count',
    )
  })

  it('answers null for a query a derived table cannot hold', () => {
    for (const text of [
      'WITH x AS (SELECT 1 AS a) SELECT a FROM x',
      'SELECT TOP (5) a FROM t',
      'SELECT a FROM t OPTION (RECOMPILE)',
      'SELECT a INTO #x FROM t',
      'EXEC p',
    ]) {
      expect(countQuery(text), text).toBeNull()
    }
  })
})
