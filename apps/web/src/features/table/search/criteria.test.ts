import type { SearchColumn } from '@bettermyadmin/contracts'
import { describe, expect, it } from 'vitest'
import { searchFieldError } from './criteria.tsx'

const INT = { dataType: 'INT', input: { kind: 'number' } } as unknown as SearchColumn
const BAD = 'Please enter a valid number!'

/** Runs `f` and fails when it took longer than `ms`: the inputs below took seconds or more with pma's regexes. */
function fast<T>(f: () => T, ms = 1000): T {
  const start = performance.now()
  const out = f()
  expect(performance.now() - start).toBeLessThan(ms)
  return out
}

describe('the number of a criterion is checked in linear time', () => {
  it('one number: many digits and then not a number', () => {
    expect(fast(() => searchFieldError(INT, '=', `${'1'.repeat(10_000)}x`))).toBe(BAD)
  })

  it('a list: many numbers, then many digits and not a number', () => {
    expect(fast(() => searchFieldError(INT, 'IN (...)', `${'1,'.repeat(3000)}${'1'.repeat(3000)}x`))).toBe(
      BAD,
    )
    expect(fast(() => searchFieldError(INT, 'IN (...)', `${'1'.repeat(40)}x`))).toBe(BAD)
  })

  it('takes the numbers it took', () => {
    for (const v of ['1', '-1', '+1.5', '.5', '1.', '1e5', '0x1F', '1.5E-3'])
      expect(searchFieldError(INT, '=', v), v).toBeNull()
    expect(searchFieldError(INT, 'IN (...)', '1, 2.5, .5, 0xff, 3e2')).toBeNull()
    // the second form is not anchored at the start, as in pma: 'e5' passes for its 5
    for (const v of ['.', 'x', '1x']) expect(searchFieldError(INT, '=', v), v).toBe(BAD)
    expect(searchFieldError(INT, 'IN (...)', '1,,2')).toBe(BAD)
  })
})
