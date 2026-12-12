import { describe, expect, it } from 'vitest'
import { ERROR_KINDS, REPRESENTATIONS, engineError, isEngineError } from '../src/index.ts'

describe('engineError', () => {
  it('defaults the optional parts to null', () => {
    expect(
      engineError({ engine: 'postgresql', kind: 'syntax', message: 'syntax error at or near "FORM"' }),
    ).toEqual({
      engine: 'postgresql',
      kind: 'syntax',
      message: 'syntax error at or near "FORM"',
      detail: null,
      hint: null,
      code: null,
      sqlState: null,
      position: null,
      line: null,
      statement: null,
      docUrl: null,
    })
  })
  it('keeps what is given', () => {
    const e = engineError({
      engine: 'mysql',
      kind: 'constraint',
      message: 'Duplicate entry',
      code: '1062',
      sqlState: '23000',
      position: 0,
      detail: 'Key (id)=(1) already exists.',
      hint: 'Use another key.',
    })
    expect(e.detail).toBe('Key (id)=(1) already exists.')
    expect(e.hint).toBe('Use another key.')
    expect(e.code).toBe('1062')
    expect(e.sqlState).toBe('23000')
    expect(e.position).toBe(0)
  })
  it('is recognised after a round trip through JSON, and nothing else is', () => {
    const e = engineError({ engine: 'mysql', kind: 'auth', message: 'Access denied' })
    expect(isEngineError(JSON.parse(JSON.stringify(e)))).toBe(true)
    expect(isEngineError(new Error('x'))).toBe(false)
    expect(isEngineError({ engine: 'mysql', kind: 'weird', message: 'x' })).toBe(false)
    expect(isEngineError(null)).toBe(false)
  })
  it('has closed lists of kinds and representations', () => {
    expect(new Set(ERROR_KINDS).size).toBe(ERROR_KINDS.length)
    expect(ERROR_KINDS).toContain('other')
    expect(new Set(REPRESENTATIONS).size).toBe(REPRESENTATIONS.length)
    expect(REPRESENTATIONS).toContain('opaque')
  })
})
