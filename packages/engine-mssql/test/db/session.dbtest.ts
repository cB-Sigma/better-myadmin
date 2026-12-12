/** Running batches: results, messages, errors and their lines, parameters, limits and cancelling. */
import type { Cell, ResultItem } from '@bettermyadmin/engine-api'
import type { ExecuteOptions, StatementLog } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MSSQL_TSQL, type MssqlSession, createMssqlEngine } from '../../src/server/index.ts'
import { dropDatabase, freshDatabase, harness, inDatabase, named, request } from './support.ts'

const DB = named('session')
const h = harness(DB)

async function run(
  s: MssqlSession,
  text: string,
  params?: Cell[],
  opts?: ExecuteOptions,
): Promise<ResultItem[]> {
  const out: ResultItem[] = []
  for await (const item of s.execute({ language: MSSQL_TSQL, text, ...(params ? { params } : {}) }, opts)) {
    out.push(item)
  }
  return out
}
const kinds = (items: ResultItem[]) => items.map((i) => i.kind)
const rowsOf = (items: ResultItem[]) => items.flatMap((i) => (i.kind === 'rows' ? i.rows : []))
const errorOf = (items: ResultItem[]) => {
  const last = items.at(-1)
  return last?.kind === 'error' ? last.error : null
}

beforeAll(async () => {
  await freshDatabase(DB)
})
afterAll(async () => {
  await h.close()
  await dropDatabase(DB)
})

describe('a batch', () => {
  it('gives every result of several statements in order, and the counts between them', async () => {
    await h.using(async (s) => {
      const items = await run(
        s,
        'CREATE TABLE #t (a int); INSERT #t VALUES (1), (2), (3); SELECT a FROM #t ORDER BY a; UPDATE #t SET a = a + 1 WHERE a > 1; SELECT COUNT(*) AS n FROM #t',
      )
      expect(kinds(items)).toEqual(['done', 'columns', 'rows', 'done', 'done', 'columns', 'rows', 'done'])
      expect(items[0]).toMatchObject({ kind: 'done', affected: 3 })
      expect(items[1]).toMatchObject({
        columns: [{ name: 'a', nativeType: 'int', rep: 'integer', source: null }],
      })
      expect(items[2]).toMatchObject({ rows: [['1'], ['2'], ['3']] })
      expect(items[3]).toMatchObject({ kind: 'done', affected: null })
      expect(items[4]).toMatchObject({ kind: 'done', affected: 2 })
      expect(items[6]).toMatchObject({ rows: [['3']] })
    })
  })

  it('passes PRINT and low-severity RAISERROR on as notices, in their place', async () => {
    await h.using(async (s) => {
      const items = await run(
        s,
        "PRINT 'before'; SELECT 1 AS a; RAISERROR('careful %d', 10, 1, 7); PRINT 'after'",
      )
      expect(kinds(items)).toEqual(['notice', 'columns', 'rows', 'done', 'notice', 'notice'].concat([]))
      expect(items[0]).toEqual({ kind: 'notice', level: 'info', message: 'before' })
      expect(items[4]).toMatchObject({ kind: 'notice', message: 'careful 7' })
      expect(items[5]).toMatchObject({ kind: 'notice', message: 'after' })
    })
  })

  it('ends with a done even when the batch says nothing', async () => {
    await h.using(async (s) => {
      expect(kinds(await run(s, 'DECLARE @x int'))).toEqual(['done'])
      expect(kinds(await run(s, 'SET NOCOUNT ON; CREATE TABLE #q (a int); INSERT #q VALUES (1)'))).toEqual([
        'done',
      ])
    })
  })

  it('reports an error with its number, kind and line in the batch', async () => {
    await h.using(async (s) => {
      const syntax = errorOf(await run(s, 'SELECT 1,\n  2,\n  FROM nowhere'))
      expect(syntax).toMatchObject({ engine: 'mssql', kind: 'syntax', code: '156', line: 3 })
      expect(syntax?.statement).toBe('SELECT 1,\n  2,\n  FROM nowhere')
      const missing = errorOf(await run(s, '\n\nSELECT * FROM dbo.no_such_table'))
      expect(missing).toMatchObject({ kind: 'not-found', code: '208', line: 3 })
      // an unbalanced parenthesis draws two messages: the first is the diagnosis
      const two = errorOf(await run(s, "SELECT (1\nSELECT 'x"))
      expect(two).toMatchObject({ kind: 'syntax' })
      expect(two?.line).not.toBeNull()
    })
  })

  it('gives the results before a failing statement, and the error last', async () => {
    await h.using(async (s) => {
      const items = await run(s, 'SELECT 1 AS a; SELECT 1 / 0 AS b; SELECT 3 AS c')
      expect(errorOf(items)).toMatchObject({ code: '8134', line: 1 })
      expect(rowsOf(items)[0]).toEqual(['1'])
      // a division by zero ends the statement, not the batch: the third query still answers
      expect(rowsOf(items)).toContainEqual(['3'])
      expect(kinds(items).filter((k) => k === 'error')).toHaveLength(1)
    })
  })

  it('says every failure where it happened, with the heading of the server tools', async () => {
    await h.using(async (s) => {
      const items = await run(
        s,
        "PRINT 'one'\nSELECT 1/0 AS a\nPRINT 'two'\nRAISERROR('again', 16, 3)\nRAISERROR('mild', 5, 2)\nSELECT 2 AS b",
      )
      const said = items.flatMap((i) =>
        i.kind === 'notice' ? [`${i.level}:${i.message}`] : i.kind === 'columns' ? ['columns'] : [],
      )
      expect(said).toEqual([
        'info:one',
        'columns',
        'error:Divide by zero error encountered.',
        'info:two',
        'error:again',
        'warning:mild',
        'columns',
      ])
      const errors = items.flatMap((i) => (i.kind === 'notice' && i.level === 'error' ? [i] : []))
      expect(errors[0]).toMatchObject({ code: '8134', line: 2, label: 'Msg 8134, Level 16, State 1, Line 2' })
      expect(errors[1]).toMatchObject({
        code: '50000',
        line: 4,
        label: 'Msg 50000, Level 16, State 3, Line 4',
      })
      const mild = items.find((i) => i.kind === 'notice' && i.level === 'warning')
      expect(mild).toMatchObject({ label: 'Msg 50000, Level 5, State 2, Line 5' })
      // the first failure is still what ends the stream
      expect(errorOf(items)).toMatchObject({ code: '8134', line: 2 })
      expect(items.find((i) => i.kind === 'notice' && i.message === 'one')).toEqual({
        kind: 'notice',
        level: 'info',
        message: 'one',
      })
    })
  })

  it('names the procedure, not a line of the batch, when the error is inside one', async () => {
    await h.using(async (s) => {
      await run(s, 'CREATE PROCEDURE dbo.fails AS\nBEGIN\n  SELECT 1 / 0\nEND')
      const e = errorOf(await run(s, '\n\nEXEC dbo.fails'))
      expect(e).toMatchObject({ code: '8134', line: null })
      expect(e?.detail).toMatch(/fails, line 3$/)
    })
  })

  it('refuses a query of another language before sending anything', async () => {
    await h.using(async (s) => {
      await expect(async () => {
        for await (const _ of s.execute({ language: 'sql:postgresql', text: 'SELECT 1' })) {
          // nothing
        }
      }).rejects.toThrow(TypeError)
    })
  })
})

describe('parameters', () => {
  it('sends text as nvarchar and bytes as varbinary, and the server converts', async () => {
    await h.using(async (s) => {
      const items = await run(s, 'SELECT @p0 AS t, CAST(@p1 AS int) + 1 AS n, @p2 AS b, @p3 AS missing', [
        'naïve – ☃ 𝄞',
        '41',
        { b64: Buffer.from([0, 255, 16]).toString('base64'), bytes: 3 },
        null,
      ])
      expect(errorOf(items)).toBeNull()
      expect(rowsOf(items)).toEqual([['naïve – ☃ 𝄞', '42', { b64: 'AP8Q', bytes: 3 }, null]])
    })
  })

  it('never reads a parameter as query text', async () => {
    await h.using(async (s) => {
      const items = await run(s, 'SELECT @p0 AS v', ["'; DROP DATABASE x; --"])
      expect(rowsOf(items)).toEqual([["'; DROP DATABASE x; --"]])
    })
  })

  it('answers a value that is not text, null or bytes with an error item', async () => {
    await h.using(async (s) => {
      const items = await run(s, 'SELECT @p0', [{ list: ['a'] }])
      expect(kinds(items)).toEqual(['error'])
      expect(errorOf(items)).toMatchObject({ kind: 'invalid-value' })
    })
  })
})

describe('session state', () => {
  it('keeps what a batch without parameters SETs, temporary tables and the transaction', async () => {
    const s = await h.dedicated()
    try {
      await run(
        s,
        'SET LANGUAGE Deutsch; SET DATEFORMAT dmy; CREATE TABLE #keep (a int); INSERT #keep VALUES (5)',
      )
      expect(rowsOf(await run(s, 'SELECT @@LANGUAGE, a FROM #keep'))).toEqual([['Deutsch', '5']])
      expect(rowsOf(await run(s, "SELECT CONVERT(nvarchar(10), CAST('13/02/2020' AS date), 23)"))).toEqual([
        ['2020-02-13'],
      ])
      expect(s.transaction).toBe('idle')
      await run(s, 'BEGIN TRANSACTION; UPDATE #keep SET a = 6')
      expect(s.transaction).toBe('open')
      expect(rowsOf(await run(s, 'SELECT @@TRANCOUNT'))).toEqual([['1']])
      await run(s, 'ROLLBACK')
      expect(s.transaction).toBe('idle')
      await run(s, 'BEGIN TRAN; BEGIN TRAN; COMMIT')
      expect(s.transaction).toBe('open')
      await run(s, 'COMMIT')
      expect(s.transaction).toBe('idle')
    } finally {
      s.destroy()
    }
  })

  it('knows who is signed in', async () => {
    await h.using(async (s) => {
      expect(await s.account()).toEqual({ user: 'sa', privileged: true })
      expect(s.settings).toEqual({ database: DB })
      expect(s.identity.flavor).toBe('sqlserver')
      expect(s.identity.versionInt).toBeGreaterThanOrEqual(14_000_000)
    })
  })
})

describe('limits', () => {
  const MANY =
    'SELECT TOP (20000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_columns AS a CROSS JOIN sys.all_columns AS b'

  it('stops reading at maxRows and leaves the connection usable', async () => {
    await h.using(async (s) => {
      const items = await run(s, MANY, undefined, { maxRows: 10 })
      expect(rowsOf(items)).toHaveLength(10)
      expect(errorOf(items)).toBeNull()
      expect(items.at(-1)?.kind).toBe('done')
      expect(rowsOf(await run(s, 'SELECT 1'))).toEqual([['1']])
    })
  })

  it('limits each result of a batch of several, and runs every statement', async () => {
    await h.using(async (s) => {
      const items = await run(
        s,
        `CREATE TABLE #n (n int); ${MANY}; INSERT #n VALUES (1); SELECT n FROM #n`,
        undefined,
        { maxRows: 3 },
      )
      expect(errorOf(items)).toBeNull()
      expect(rowsOf(items)).toEqual([['1'], ['2'], ['3'], ['1']])
    })
  })

  it('streams a large result in order', async () => {
    await h.using(async (s) => {
      const rows = rowsOf(await run(s, MANY, undefined, { unbuffered: true }))
      expect(rows).toHaveLength(20000)
      expect(rows[0]).toEqual(['1'])
      expect(rows[19999]).toEqual(['20000'])
    })
  })

  it('refuses an unbuffered run of more than one statement or batch', async () => {
    await h.using(async (s) => {
      for (const text of ['SELECT 1; SELECT 2', 'SELECT 1\nGO\nSELECT 2']) {
        const items = await run(s, text, undefined, { unbuffered: true })
        expect(kinds(items)).toEqual(['error'])
        expect(errorOf(items)?.message).toMatch(/one batch with one statement/)
      }
    })
  })
})

describe('cancelling', () => {
  it('stops a statement from another place and keeps the connection', async () => {
    await h.using(async (s) => {
      const started = Date.now()
      const pending = run(s, "WAITFOR DELAY '00:00:20'; SELECT 1")
      await new Promise((r) => setTimeout(r, 300))
      await h.engine.connector.cancel(request(inDatabase(DB), h.loginKey), s.target)
      const items = await pending
      expect(errorOf(items)).toMatchObject({ kind: 'cancelled' })
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(s.lost).toBe(false)
      expect(rowsOf(await run(s, 'SELECT 2'))).toEqual([['2']])
    })
  })

  it('stops on an abort signal, also one that fired before the run', async () => {
    await h.using(async (s) => {
      const ac = new AbortController()
      const pending = run(s, "WAITFOR DELAY '00:00:20'", undefined, { signal: ac.signal })
      setTimeout(() => ac.abort(), 200)
      expect(errorOf(await pending)).toMatchObject({ kind: 'cancelled' })
      const fired = new AbortController()
      fired.abort()
      expect(
        errorOf(await run(s, "WAITFOR DELAY '00:00:20'", undefined, { signal: fired.signal })),
      ).toMatchObject({
        kind: 'cancelled',
      })
      expect(rowsOf(await run(s, 'SELECT 3'))).toEqual([['3']])
    })
  })

  it('does nothing for a connection that is not there', async () => {
    await expect(
      h.engine.connector.cancel(request(inDatabase(DB), h.loginKey), { conn: 999_999 }),
    ).resolves.toBeUndefined()
    await expect(
      h.engine.connector.cancel(request(inDatabase(DB), h.loginKey), { conn: 'x' }),
    ).rejects.toThrow()
  })
})

describe('the statement log', () => {
  it('records what ran, how many rows, the error, and the redacted text instead of the real one', async () => {
    const entries: Parameters<StatementLog['record']>[0][] = []
    const engine = createMssqlEngine()
    const s = (await engine.connector.openDedicated(
      request(inDatabase(DB), 'log-test', { record: (e) => entries.push(e) }),
    )) as MssqlSession
    try {
      entries.length = 0
      await run(s, 'SELECT 1 UNION ALL SELECT 2', undefined, { label: 'two' })
      await run(s, 'SELECT * FROM dbo.nope')
      await run(s, "CREATE LOGIN x WITH PASSWORD = 'secret'; SELECT 1 / 0", undefined, {
        logAs: "CREATE LOGIN x WITH PASSWORD = '***'",
      })
      expect(entries).toHaveLength(3)
      expect(entries[0]).toMatchObject({
        query: { text: 'SELECT 1 UNION ALL SELECT 2' },
        label: 'two',
        rows: 2,
      })
      expect(entries[1]).toMatchObject({ rows: null, error: { kind: 'not-found' } })
      expect(entries[2]).toMatchObject({
        redacted: true,
        query: { text: "CREATE LOGIN x WITH PASSWORD = '***'" },
      })
      expect(JSON.stringify(entries)).not.toContain('secret')
    } finally {
      s.destroy()
      await engine.connector.closeAll()
    }
  })
})
