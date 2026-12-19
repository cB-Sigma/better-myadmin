import { describe, expect, it } from 'vitest'
import { Params } from '../src/params.ts'
import { jsonEncode } from '../src/php.ts'
import { trim } from '../src/plugins/codegen.ts'

/** Runs `f` and fails when it took longer than `ms`: the inputs below took seconds with the regexes they replace. */
function fast<T>(f: () => T, ms = 1000): T {
  const start = performance.now()
  const out = f()
  expect(performance.now() - start).toBeLessThan(ms)
  return out
}

describe('the export reads what it is sent in linear time', () => {
  it('a form field of many [ without a ]', () => {
    const p = new Params([[`aliases${'['.repeat(100_000)}`, 'x']])
    expect(fast(() => p.tree('aliases'))).toEqual({})
    expect(new Params([['aliases[a[b]', 'x']]).tree('aliases')).toEqual({ 'a[b': 'x' })
    expect(new Params([['aliases[]junk[c]', 'x']]).tree('aliases')).toEqual({ '0': { c: 'x' } })
  })

  it('a form field named __proto__ is a key like any other and reaches no prototype', () => {
    const tree = new Params([
      ['aliases[__proto__][polluted]', 'yes'],
      ['aliases[constructor][prototype][polluted]', 'yes'],
    ]).tree('aliases') as Record<string, Record<string, unknown>>
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.keys(tree)).toEqual(['__proto__', 'constructor'])
    expect(tree.__proto__?.polluted).toBe('yes')
  })

  it("the names of a table's columns, trimmed as PHP does, with a long run of spaces inside", () => {
    expect(fast(() => trim(`x${' '.repeat(100_000)}x`))).toBe(`x${' '.repeat(100_000)}x`)
    expect(trim(' \n\t\v\0a b\r ')).toBe('a b')
  })

  it('numbers in JSON as PHP writes them', () => {
    expect(jsonEncode([1e21, 1.5, 2 ** 60])).toBe('[1e+21,1.5,1152921504606847000.0]')
  })
})
