/** The T-SQL language port: what it writes is run by a server, not only read. */
import { type Cell, type ResultItem, ref } from '@bettermyadmin/engine-api'
import type { SqlLanguagePort } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MSSQL_TSQL, type MssqlSession } from '../../src/server/index.ts'
import { admin, dropDatabase, freshDatabase, harness, named } from './support.ts'

const DB = named('language')
const h = harness(DB)
const sql = h.engine.feature('sqlLanguage') as SqlLanguagePort
const numbers = ref(1, ['database', DB], ['schema', 'dbo'], ['table', 'numbers'])

async function rows(s: MssqlSession, text: string): Promise<Cell[][]> {
  const out: Cell[][] = []
  for await (const item of s.execute({ language: MSSQL_TSQL, text }) as AsyncIterable<ResultItem>) {
    if (item.kind === 'rows') out.push(...item.rows)
    if (item.kind === 'error') throw new Error(`${item.error.message}\n${text}`)
  }
  return out
}
/** A session for the calls that take one and only read its settings. */
let own: MssqlSession
const first = async (s: MssqlSession, text: string) => (await rows(s, text)).map((r) => r[0])

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    DB,
    'CREATE TABLE dbo.numbers (n int PRIMARY KEY, word nvarchar(20) NOT NULL, [odd ]] name] int NULL)',
    "INSERT dbo.numbers VALUES (1, N'one', 1), (2, N'two', NULL), (3, N'three', 3), (4, N'four', NULL), (5, N'five', 5), (6, N'six', NULL)",
  )
  own = await h.dedicated()
})
afterAll(async () => {
  own.destroy()
  await h.close()
  await dropDatabase(DB)
})

describe('rewrite', () => {
  const limit = (text: string, n: number, offset = 0) => sql.rewrite(text, { limit: n, offset }, own)

  it('adds a row limit the server accepts, with and without an ORDER BY of the query', async () => {
    await h.using(async (s) => {
      for (const [query, n, offset, expected] of [
        ['SELECT n FROM dbo.numbers ORDER BY n', 2, 0, ['1', '2']],
        ['SELECT n FROM dbo.numbers ORDER BY n DESC', 2, 3, ['3', '2']],
        ['SELECT n FROM dbo.numbers ORDER BY n;', 3, 4, ['5', '6']],
        ['SELECT n FROM dbo.numbers WHERE n > 2 ORDER BY n -- the big ones', 2, 1, ['4', '5']],
        [
          'WITH big AS (SELECT n FROM dbo.numbers WHERE n > 3) SELECT n FROM big ORDER BY n',
          2,
          0,
          ['4', '5'],
        ],
        ['SELECT n FROM dbo.numbers ORDER BY n OPTION (MAXDOP 1)', 2, 0, ['1', '2']],
        [
          'SELECT n FROM dbo.numbers WHERE n IN (SELECT TOP (2) n FROM dbo.numbers ORDER BY n DESC) ORDER BY n',
          1,
          1,
          ['6'],
        ],
      ] as const) {
        const text = limit(query, n, offset)
        expect(text, query).not.toBeNull()
        expect(await first(s, text as string), text as string).toEqual(expected)
      }
      // no order of its own: the limit still runs, and takes that many rows
      const unordered = limit('SELECT n FROM dbo.numbers', 4)
      expect(unordered).toMatch(/ORDER BY \(SELECT NULL\) OFFSET 0 ROWS FETCH NEXT 4 ROWS ONLY$/)
      expect(await first(s, unordered as string)).toHaveLength(4)
    })
  })

  it('leaves alone what a limit would break or change', () => {
    for (const query of [
      'SELECT TOP (3) n FROM dbo.numbers ORDER BY n',
      'SELECT n FROM dbo.numbers ORDER BY n OFFSET 1 ROWS',
      'SELECT n INTO #copy FROM dbo.numbers',
      'SELECT n FROM dbo.numbers FOR XML AUTO',
      'SELECT DISTINCT word FROM dbo.numbers',
      'SELECT n FROM dbo.numbers UNION SELECT n FROM dbo.numbers',
      'SELECT 1; SELECT 2',
      'EXEC sp_who',
      "UPDATE dbo.numbers SET word = N'x'",
    ]) {
      expect(limit(query, 10), query).toBeNull()
    }
  })

  it('runs a query that draws from a sequence as written, and it draws one number', async () => {
    await h.using(async (s) => {
      await first(s, 'CREATE SEQUENCE dbo.ticket AS int START WITH 100 INCREMENT BY 5')
      const query = 'SELECT NEXT VALUE FOR dbo.ticket AS n'
      expect(limit(query, 10)).toBeNull()
      expect(sql.countQuery?.(query, s) ?? null).toBeNull()
      expect(await first(s, query)).toEqual(['100'])
      expect(await first(s, query)).toEqual(['105'])
      await first(s, 'DROP SEQUENCE dbo.ticket')
    })
  })

  it('sorts by a column of the result and then limits', async () => {
    await h.using(async (s) => {
      const text = sql.rewrite(
        'SELECT n, word FROM dbo.numbers',
        {
          orderBy: [{ column: 'word', dir: 'desc' }],
          limit: 3,
          offset: 0,
        },
        s,
      )
      expect(text).not.toBeNull()
      expect(await first(s, text as string)).toEqual(['2', '3', '6'])
      const odd = sql.rewrite(
        'SELECT n, [odd ]] name] FROM dbo.numbers',
        {
          orderBy: [
            { column: 'odd ] name', dir: 'desc' },
            { column: 'n', dir: 'asc' },
          ],
        },
        s,
      )
      expect(await first(s, odd as string)).toEqual(['5', '3', '1', '2', '4', '6'])
    })
  })
})

describe('countQuery', () => {
  it('counts the rows of a query on the server', async () => {
    await h.using(async (s) => {
      for (const [query, n] of [
        ['SELECT n FROM dbo.numbers', '6'],
        ['SELECT n FROM dbo.numbers WHERE n > 4 ORDER BY n;', '2'],
        ['SELECT DISTINCT [odd ]] name] FROM dbo.numbers', '4'],
        ['SELECT n FROM dbo.numbers UNION ALL SELECT n FROM dbo.numbers', '12'],
        ['SELECT n, word FROM dbo.numbers -- all of them', '6'],
      ] as const) {
        const text = sql.countQuery?.(query, own) ?? null
        expect(text, query).not.toBeNull()
        expect(await first(s, text as string), text as string).toEqual([n])
      }
      for (const query of [
        'WITH a AS (SELECT 1 AS x) SELECT x FROM a',
        'SELECT TOP (2) n FROM dbo.numbers',
        'SELECT n FROM dbo.numbers OPTION (RECOMPILE)',
        'DELETE dbo.numbers',
        'SELECT 1; SELECT 2',
      ]) {
        expect(sql.countQuery?.(query, own) ?? null, query).toBeNull()
      }
    })
  })
})

describe('split and classify', () => {
  it('cuts a script at GO, repeats by its count and leaves out GO 0', async () => {
    const script =
      'CREATE TABLE #t (a int)\nGO\nINSERT #t VALUES (1)\nGO 3\nINSERT #t VALUES (100)\nGO 0\nSELECT COUNT(*), SUM(a) FROM #t\n'
    const batches = sql.split(script, own)
    expect(batches.map((b) => [b.text, b.repeat])).toEqual([
      ['CREATE TABLE #t (a int)', undefined],
      ['INSERT #t VALUES (1)', 3],
      ['SELECT COUNT(*), SUM(a) FROM #t', undefined],
    ])
    for (const b of batches) expect(script.slice(b.start, b.end)).toBe(b.text)
    const s = await h.dedicated()
    try {
      let last: Cell[][] = []
      for (const b of batches) for (let i = 0; i < (b.repeat ?? 1); i++) last = await rows(s, b.text)
      expect(last).toEqual([['3', '3']])
    } finally {
      s.destroy()
    }
  })

  it('says what a batch does', async () => {
    await h.using(async (s) => {
      const c = (text: string) => sql.classify(text, s)
      expect(c('SELECT n FROM dbo.numbers')).toMatchObject({
        type: 'SELECT',
        returnsRows: true,
        pageable: true,
        effect: 'read',
        single: true,
        switchesTo: null,
        reloads: false,
      })
      expect(c('WITH a AS (SELECT 1 AS x) SELECT x FROM a')).toMatchObject({
        type: 'WITH',
        returnsRows: true,
      })
      expect(c("UPDATE dbo.numbers SET word = N'x'")).toMatchObject({
        type: 'UPDATE',
        returnsRows: false,
        effect: 'data',
      })
      expect(c('CREATE TABLE dbo.t (a int)')).toMatchObject({ effect: 'structure', reloads: true })
      expect(c('SELECT 1; SELECT 2')).toMatchObject({ single: false, pageable: false })
      // a bare name is a procedure call
      expect(c('sp_who')).toMatchObject({ type: 'EXEC', single: true, pageable: false })
      expect(c(`USE ${DB}`)).toMatchObject({ switchesTo: null })
      expect(c('USE [master]')).toMatchObject({
        switchesTo: { server: 1, path: [{ kind: 'database', name: 'master' }] },
        reloads: true,
      })
      expect(c('ALTER DATABASE CURRENT SET RECOVERY SIMPLE').standalone).toBe(true)
      expect(c('SELECT 1').standalone).toBe(false)
    })
  })
})

describe('names, literals and filters', () => {
  it('quotes so that the server reads the same name and the same text back', async () => {
    await h.using(async (s) => {
      for (const name of ['plain', 'odd ] name', 'with "quotes"', "it's", 'select', 'ünï 𝄞']) {
        const out = await rows(s, `SELECT 1 AS ${sql.quoteIdentifier(name)}`)
        expect(out).toEqual([['1']])
        const items: ResultItem[] = []
        for await (const i of s.execute({
          language: MSSQL_TSQL,
          text: `SELECT 1 AS ${sql.quoteIdentifier(name)}`,
        }))
          items.push(i)
        expect(items[0]).toMatchObject({ kind: 'columns', columns: [{ name }] })
      }
      for (const value of [
        'plain',
        "it's",
        "''",
        'line\nbreak',
        'ünï 𝄞 ☃',
        '',
        "'; DROP TABLE dbo.numbers; --",
      ]) {
        expect(await first(s, `SELECT ${sql.quoteLiteral(value, s)}`), value).toEqual([value])
      }
      expect(sql.qualify(numbers)).toBe(`[${DB}].[dbo].[numbers]`)
      expect(await first(s, `SELECT COUNT(*) FROM ${sql.qualify(numbers)}`)).toEqual(['6'])
    })
  })

  it('writes a filter as a condition with its values in it', async () => {
    await h.using(async (s) => {
      const container = await h.engine.catalog.describe(s, numbers)
      const where = async (filter: Parameters<NonNullable<SqlLanguagePort['compileFilter']>>[0]) => {
        const text = await sql.compileFilter?.(filter, container, s)
        return first(s, `SELECT n FROM dbo.numbers WHERE ${text} ORDER BY n`)
      }
      expect(await where({ field: ['word'], op: 'startsWith', value: 't' })).toEqual(['2', '3'])
      expect(await where({ field: ['word'], op: 'eq', value: "it's" })).toEqual([])
      expect(
        await where({
          or: [
            { field: ['n'], op: 'in', values: ['1', '6'] },
            {
              and: [
                { field: ['odd ] name'], op: 'isNull' },
                { field: ['n'], op: 'lt', value: '3' },
              ],
            },
          ],
        }),
      ).toEqual(['1', '2', '6'])
      expect(await where({ raw: { language: MSSQL_TSQL, text: 'n % 2 = 0 -- even' } })).toEqual([
        '2',
        '4',
        '6',
      ])
      expect(await first(s, 'SELECT n FROM dbo.numbers')).toHaveLength(6)
    })
  })

  it('redacts the secrets of a batch', () => {
    const out = sql.redact?.("CREATE LOGIN app WITH PASSWORD = 'hunter2'; SELECT 'kept'", own)
    expect(out).not.toContain('hunter2')
    expect(out).toContain("'kept'")
  })
})
