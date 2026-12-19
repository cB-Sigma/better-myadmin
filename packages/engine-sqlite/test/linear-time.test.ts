import { describe, expect, it } from 'vitest'
import { bindOf } from '../src/server/values.ts'

describe('values sent to SQLite read in linear time', () => {
  it('a real of many digits and then not a number is refused at once', () => {
    const start = performance.now()
    expect(() => bindOf({ t: 'real', v: `${'1'.repeat(100_000)}x` })).toThrow('is not a number')
    expect(performance.now() - start).toBeLessThan(1000)
    expect(bindOf({ t: 'real', v: '1.' })).toBe(1)
    expect(bindOf({ t: 'real', v: '.5e1' })).toBe(5)
  })
})
