import { describe, expect, it } from 'vitest'
import { lookForUse } from '../../src/query/import.ts'
import { isNumericText } from '../../src/routes/user-store.ts'

describe('Import::lookForUse in linear time', () => {
  it('a database name with a long run of semicolons inside it', () => {
    const name = `a${';'.repeat(100_000)}b`
    const start = performance.now()
    expect(lookForUse(`USE ${name};;`)).toBe(name)
    expect(performance.now() - start).toBeLessThan(1000)
    expect(lookForUse('USE ;;abc;')).toBe('abc')
    expect(lookForUse('USE `x`;')).toBe('x')
  })
})

describe('is_numeric of a request value in linear time', () => {
  it('many digits and then not a number', () => {
    const start = performance.now()
    expect(isNumericText(`${'1'.repeat(100_000)}x`)).toBe(false)
    expect(performance.now() - start).toBeLessThan(1000)
    for (const v of ['240', ' 1.5 ', '1.', '.5', '-2e3']) expect(isNumericText(v), v).toBe(true)
    for (const v of ['', '.', 'e3', '1x', '0x1A']) expect(isNumericText(v), v).toBe(false)
  })
})
