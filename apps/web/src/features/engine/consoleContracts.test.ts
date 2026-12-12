import { describe, expect, it } from 'vitest'
import { ApiError } from '../../lib/api.ts'
import { cutByRow, cutFields, mergeApplied, viewOf } from './results.ts'
import {
  clock,
  holdsTransaction,
  keepAliveEvery,
  secondsLeft,
  sessionLostOf,
  warnWithin,
} from './sessionLost.ts'

describe('a console session the server ended for being idle', () => {
  it('is read from the refusal of the next run', () => {
    const e = new ApiError(409, {
      code: 'CONSOLE_EXPIRED',
      message: 'expired',
      transactionRolledBack: true,
    } as ApiError['envelope'])
    expect(sessionLostOf(e)).toEqual({ transaction: true, idle: true })
  })
})

describe('keep-alive', () => {
  it('beats at a third of the shorter limit, never under five seconds', () => {
    expect(keepAliveEvery({ idleTimeout: 600, transactionIdleTimeout: 1800 })).toBe(200_000)
    expect(keepAliveEvery({ idleTimeout: 6, transactionIdleTimeout: 9 })).toBe(5_000)
    expect(keepAliveEvery(null)).toBeNull()
    expect(keepAliveEvery({ idleTimeout: 0, transactionIdleTimeout: 0 })).toBeNull()
  })
  it('only while something is open', () => {
    expect(holdsTransaction('open')).toBe(true)
    expect(holdsTransaction('failed')).toBe(true)
    expect(holdsTransaction('idle')).toBe(false)
    expect(holdsTransaction(null)).toBe(false)
  })
})

describe('the time left before an idle session ends', () => {
  const at = '2026-01-01T00:10:00.000Z'
  const now = Date.parse('2026-01-01T00:09:00.000Z')
  it('is said when near and a transaction is open', () => {
    expect(secondsLeft(at, 'open', now, 120)).toBe(60)
    expect(secondsLeft(at, 'failed', now, 120)).toBe(60)
    expect(secondsLeft(at, 'open', now, 30)).toBeNull()
    expect(secondsLeft(at, 'idle', now, 120)).toBeNull()
    expect(secondsLeft(null, 'open', now, 120)).toBeNull()
    expect(secondsLeft('nonsense', 'open', now, 120)).toBeNull()
    expect(secondsLeft(at, 'open', now + 120_000, 120)).toBe(0)
  })
  it('warns in the last two minutes, or the last quarter of a short limit', () => {
    expect(warnWithin({ idleTimeout: 600, transactionIdleTimeout: 1800 })).toBe(120)
    expect(warnWithin({ idleTimeout: 60, transactionIdleTimeout: 120 })).toBe(30)
    expect(warnWithin({ idleTimeout: 6, transactionIdleTimeout: 8 })).toBe(10)
    expect(warnWithin(null)).toBe(120)
  })
  it('prints minutes and seconds', () => {
    expect(clock(65)).toBe('1:05')
    expect(clock(9)).toBe('0:09')
  })
})

describe('cells the server cut', () => {
  const s = {
    rows: [
      ['a', 'long…'],
      ['b', 'short'],
      ['c', 'long…'],
    ],
    editable: { container: { server: 1, path: [] }, ids: ['t1', 't2', 't3'] },
    hasMore: false,
    truncated: [
      [0, 1],
      [2, 1],
      [2, 0],
      [9, 0],
    ] as Array<[number, number]>,
  }
  const columns = [{ name: 'id' }, { name: 'body' }]
  it('are kept per row and named by column for the grid', () => {
    const view = viewOf(s)
    expect(view.cut).toEqual([[1], undefined, [1, 0]])
    expect(cutFields(view, 0, columns)).toEqual([['body']])
    expect(cutFields(view, 1, columns)).toBeUndefined()
    expect(cutFields(view, 2, columns)).toEqual([['body'], ['id']])
  })
  it('a result without any has no list', () => {
    expect(viewOf({ ...s, truncated: [] }).cut).toBeUndefined()
    expect(cutByRow([], 2)).toEqual([undefined, undefined])
  })
  it('stay with their rows when one is deleted', () => {
    const view = viewOf(s)
    const next = mergeApplied(
      view,
      [
        { name: 'id', source: null },
        { name: 'body', source: null },
      ],
      [],
      { results: [{ affected: 1 }] } as never,
      [{ kind: 'delete', id: 't1' }] as never,
    )
    expect(next.rows).toHaveLength(2)
    expect(next.cut).toEqual([undefined, [1, 0]])
  })
})
