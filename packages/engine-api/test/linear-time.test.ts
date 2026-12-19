import { describe, expect, it } from 'vitest'
import { cellBytes } from '../src/index.ts'

/** Runs `f` and fails when it took longer than `ms`: the inputs below took seconds with the regexes they replace. */
function fast<T>(f: () => T, ms = 1000): T {
  const start = performance.now()
  const out = f()
  expect(performance.now() - start).toBeLessThan(ms)
  return out
}

describe('binary cells in linear time', () => {
  it('reads the padding of a value with a long run of = inside it', () => {
    expect(() => fast(() => cellBytes({ b64: `${'='.repeat(100_000)}A`, bytes: 0 }))).toThrow('Not base64')
    expect([...cellBytes({ b64: 'AQI=', bytes: 2 })]).toEqual([1, 2])
    expect([...cellBytes({ b64: 'AQ==', bytes: 1 })]).toEqual([1])
  })
})
