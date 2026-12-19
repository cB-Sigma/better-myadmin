import { describe, expect, it } from 'vitest'
import { Parser, SelectStatement } from '../src/index.ts'
import { trailingLineComment } from '../src/parsers.ts'

describe('the SQL of a request read in linear time', () => {
  it('the -- comment that ends an expression: many on a line before a line break', () => {
    const text = `${'-- '.repeat(40_000)}\nx`
    const start = performance.now()
    expect(trailingLineComment(text)).toBe(-1)
    expect(performance.now() - start).toBeLessThan(1000)
  })

  it('finds what the regex found', () => {
    const reference = (expr: string) => {
      const m = /[ \t\n\v\f\r]*--[ \t\n\v\f\r][^\n]*$/.exec(expr)
      return m === null ? -1 : expr.length - m[0].length
    }
    for (const expr of [
      'a -- b',
      'a\t \n-- b',
      'a -- b\nc',
      'a --\n',
      'a ----  x',
      'a--b -- c',
      '-- x',
      'a -- b\n-- c',
      'a -- b\n',
      'a\n--\n',
      '--',
      '',
      'a -- b -- c',
    ])
      expect(trailingLineComment(expr), JSON.stringify(expr)).toBe(reference(expr))
  })
})

describe('the aliases of a SELECT reach no prototype', () => {
  it('a database, a table and an alias named __proto__ or constructor', () => {
    const [statement] = new Parser(
      'SELECT a.x AS y FROM __proto__.t AS a JOIN constructor.prototype AS polluted ON 1',
    ).statements
    expect(statement).toBeInstanceOf(SelectStatement)
    const aliases = (statement as SelectStatement).getAliases('db')
    expect(({} as Record<string, unknown>).a).toBeUndefined()
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.keys(aliases)).toEqual(['__proto__', 'constructor', 'db'])
    expect(JSON.parse(JSON.stringify(aliases))).toEqual(
      JSON.parse(
        '{"__proto__":{"alias":null,"tables":{"t":{"alias":"a","columns":{}}}},"constructor":{"alias":null,"tables":{"prototype":{"alias":"polluted","columns":{}}}},"db":{"alias":null,"tables":{"a":{"alias":null,"columns":{"x":"y"}}}}}',
      ),
    )
  })
})
