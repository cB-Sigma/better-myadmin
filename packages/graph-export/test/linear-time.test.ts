import { describe, expect, it } from 'vitest'
import { type GColumn, typedValue } from '../src/model.ts'

const column = (dataType: string): GColumn => ({
  name: 'c',
  type: dataType,
  dataType,
  nullable: true,
  comment: '',
  maxLength: null,
  precision: null,
})
const OPTS = { tinyintAsBoolean: true, binaryAs: 'hex' } as const

describe('values of the database read in linear time', () => {
  it('a FLOAT value of many digits and then not a number', () => {
    const text = `${'1'.repeat(100_000)}x`
    const start = performance.now()
    expect(typedValue(column('float'), Buffer.from(text), OPTS)).toEqual({ kind: 'string', text })
    expect(performance.now() - start).toBeLessThan(1000)
    expect(typedValue(column('float'), Buffer.from('1.'), OPTS).kind).toBe('float')
    expect(typedValue(column('double'), Buffer.from('-.5e3'), OPTS).kind).toBe('float')
  })
})
