import type { ColumnMeta, ResultItem } from '@bettermyadmin/engine-api'
import { engineError } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { MAX_RESULTS, ResultCollector, sameLines } from '../../src/engines/collect.ts'

const col = (name: string): ColumnMeta => ({
  name,
  nativeType: 'int',
  rep: 'integer',
  nullable: null,
  source: null,
})
const done = (affected: number | null): ResultItem => ({
  kind: 'done',
  affected,
  insertId: null,
  message: null,
  ms: 1,
})
const collect = (items: ResultItem[], ordered: boolean, limit = 3, truncate = 100) => {
  const c = new ResultCollector({ limit, truncate, ordered })
  for (const item of items) c.add(item)
  return c.finish(7)
}

/** A batch: PRINT, a count, a result, a failure after which the batch goes on, a second result. */
const batch: ResultItem[] = [
  { kind: 'notice', level: 'info', message: 'start' },
  done(2),
  { kind: 'columns', columns: [col('a')] },
  { kind: 'rows', rows: [['1'], ['2']] },
  done(null),
  { kind: 'notice', level: 'error', message: 'Divide by zero', code: '8134', line: 4, label: 'Msg 8134' },
  { kind: 'notice', level: 'warning', message: 'careful', code: '50000' },
  { kind: 'columns', columns: [col('b')] },
  { kind: 'rows', rows: [['x'], ['y'], ['z'], ['more']] },
  done(null),
  {
    kind: 'error',
    error: engineError({ engine: 'mssql', kind: 'other', message: 'Divide by zero', code: '8134', line: 4 }),
  },
]

describe('the results of one unit of a script', () => {
  it('keeps the last result and the notices for an engine of single statements', () => {
    const r = collect(batch, false)
    expect(r.columns?.[0]?.name).toBe('b')
    expect(r.rows).toEqual([['x'], ['y'], ['z']])
    expect(r.hasMore).toBe(true)
    expect(r.earlier).toEqual([])
    expect(r.messages).toEqual([])
    // a failure said in its place is not one of the notices: it is the error
    expect(r.notices).toEqual([
      { level: 'info', message: 'start' },
      { level: 'warning', message: 'careful', code: '50000' },
    ])
    expect(r.error?.code).toBe('8134')
    expect(r.ms).toBe(7)
  })

  it('keeps every result and what was said between them, in order', () => {
    const r = collect(batch, true)
    expect(r.earlier).toEqual([{ columns: [col('a')], rows: [['1'], ['2']], hasMore: false }])
    expect(r.columns?.[0]?.name).toBe('b')
    expect(r.rows).toHaveLength(3)
    expect(r.messages).toEqual([
      { kind: 'info', text: 'start' },
      { kind: 'affected', rows: 2 },
      { kind: 'result', set: 0, rows: 2, hasMore: false },
      { kind: 'error', text: 'Divide by zero', code: '8134', label: 'Msg 8134', line: 4 },
      { kind: 'warning', text: 'careful', code: '50000' },
      { kind: 'result', set: 1, rows: 3, hasMore: true },
    ])
  })

  it('adds the error to the messages when the server did not say it in its place', () => {
    const r = collect(
      [
        done(1),
        { kind: 'error', error: engineError({ engine: 'mssql', kind: 'connection', message: 'gone' }) },
      ],
      true,
    )
    expect(r.messages).toEqual([
      { kind: 'affected', rows: 1 },
      { kind: 'error', text: 'gone', line: null },
    ])
  })

  it('names a result that no done item ended', () => {
    const r = collect(
      [
        { kind: 'columns', columns: [col('a')] },
        { kind: 'rows', rows: [['1']] },
      ],
      true,
    )
    expect(r.messages).toEqual([{ kind: 'result', set: 0, rows: 1, hasMore: false }])
  })

  it('cuts the long cells of the earlier results and says which', () => {
    const r = collect(
      [
        { kind: 'columns', columns: [col('a'), col('b')] },
        { kind: 'rows', rows: [['short', 'x'.repeat(50)]] },
        done(null),
        { kind: 'columns', columns: [col('c')] },
        { kind: 'rows', rows: [['y'.repeat(50)]] },
        done(null),
      ],
      true,
      10,
      8,
    )
    expect(r.earlier[0]).toMatchObject({ rows: [['short', 'xxxxxxxx']], truncated: [[0, 1]] })
    // the last result is cut by the caller, after the identities of its rows were read
    expect(r.rows).toEqual([['y'.repeat(50)]])
  })

  it('carries a hundred results and counts the rest', () => {
    const items: ResultItem[] = []
    for (let i = 0; i < MAX_RESULTS + 5; i++) {
      items.push(
        { kind: 'columns', columns: [col(`c${i}`)] },
        { kind: 'rows', rows: [[String(i)]] },
        done(null),
      )
    }
    const r = collect(items, true)
    expect(r.earlier).toHaveLength(MAX_RESULTS - 1)
    expect(r.columns?.[0]?.name).toBe(`c${MAX_RESULTS - 1}`)
    expect(r.rows).toEqual([[String(MAX_RESULTS - 1)]])
    expect(r.dropped).toBe(5)
    expect(r.messages.filter((m) => m.kind === 'result')).toHaveLength(MAX_RESULTS)
  })

  it('reads a message of the engine as information', () => {
    const r = collect([{ kind: 'done', affected: null, insertId: null, message: 'VACUUM', ms: 2 }], true)
    expect(r.messages).toEqual([{ kind: 'info', text: 'VACUUM' }])
    expect(r.message).toBe('VACUUM')
    expect(r.ms).toBe(2)
  })
})

describe('a line of the text that was sent', () => {
  const written = 'SELECT a,\n  b\nFROM t;'
  it('is the same line as written when a limit was added after it', () => {
    const sent = 'SELECT a,\n  b\nFROM t\nORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 26 ROWS ONLY;'
    expect(sameLines(written, sent, 1)).toBe(true)
    expect(sameLines(written, sent, 3)).toBe(true)
    expect(sameLines(written, written, 9)).toBe(true)
  })
  it('is not when the text before it differs', () => {
    expect(sameLines(written, 'SELECT * FROM (\nSELECT a,\n  b\nFROM t) x', 2)).toBe(false)
    expect(sameLines('SELECT a\nFROM t ORDER BY a', 'SELECT a\nFROM t\nORDER BY [b] ASC', 2)).toBe(false)
    expect(sameLines('SELECT a\nFROM t ORDER BY a', 'SELECT a\nFROM t\nORDER BY [b] ASC', 1)).toBe(true)
  })
})
