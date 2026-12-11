import { describe, expect, it } from 'vitest'
import { ApiError } from '../../lib/api.ts'
import { sessionLostOf } from './sessionLost.ts'

const answer = { statements: [], skipped: 0, transaction: null, tab: 't1' }

describe('sessionLostOf', () => {
  it('is null for an answer of a living session', () => {
    expect(sessionLostOf(answer)).toBeNull()
    expect(sessionLostOf({ ...answer, sessionLost: false, transactionLost: true })).toBeNull()
  })
  it('reads the answer of a run during which the connection broke', () => {
    expect(sessionLostOf({ ...answer, sessionLost: true })).toEqual({ transaction: false })
    expect(sessionLostOf({ ...answer, sessionLost: true, transactionLost: true })).toEqual({
      transaction: true,
    })
  })
  it('reads the error of a run whose session was gone before it', () => {
    const gone = new ApiError(502, {
      code: 'ENGINE_ERROR',
      message: 'terminating connection',
      kind: 'connection',
      sessionLost: true,
      transactionLost: true,
    } as ApiError['envelope'])
    expect(sessionLostOf(gone)).toEqual({ transaction: true })
    const other = new ApiError(502, { code: 'ENGINE_ERROR', message: 'x' } as ApiError['envelope'])
    expect(sessionLostOf(other)).toBeNull()
  })
  it('is null for anything else', () => {
    expect(sessionLostOf(null)).toBeNull()
    expect(sessionLostOf(new Error('x'))).toBeNull()
    expect(sessionLostOf('sessionLost')).toBeNull()
  })
})
