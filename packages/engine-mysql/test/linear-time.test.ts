import { quoteString } from '@bettermyadmin/sql-gen'
import { describe, expect, it } from 'vitest'
import { mysqlLiteral, parseMysqlType } from '../src/language/index.ts'
import { changesSessionState } from '../src/server/connection/connection.ts'
import { mysqlSyntaxErrorPosition } from '../src/server/index.ts'

/** Runs `f` and fails when it took longer than `ms`: the inputs below took seconds with the regexes they replace. */
function fast<T>(f: () => T, ms = 1000): T {
  const start = performance.now()
  const out = f()
  expect(performance.now() - start).toBeLessThan(ms)
  return out
}

describe('the MySQL engine reads what it is sent in linear time', () => {
  it('a value of a number column with many digits and then not a number', () => {
    const text = `${'1'.repeat(100_000)}x`
    expect(fast(() => mysqlLiteral(text, parseMysqlType('decimal(10,2)'), quoteString))).toBe(`'${text}'`)
    expect(mysqlLiteral('12.50', parseMysqlType('decimal(10,2)'), quoteString)).toBe('12.50')
    expect(mysqlLiteral('1.', parseMysqlType('double'), quoteString)).toBe('1.')
    expect(mysqlLiteral('.5e3', parseMysqlType('double'), quoteString)).toBe('.5e3')
    expect(mysqlLiteral('-7', parseMysqlType('int'), quoteString)).toBe('-7')
  })

  it('a statement of many comments that are not closed is one that may change the session', () => {
    expect(fast(() => changesSessionState(`${'/**/'.repeat(28)}/*`, 'query.user'))).toBe(true)
    expect(fast(() => changesSessionState(`${'/*'.repeat(50_000)}SELECT 1`, 'query.user'))).toBe(true)
    expect(changesSessionState('/* a */ /** b **/ SELECT 1', 'query.user')).toBe(false)
    expect(changesSessionState('/* a */SELECT @x', 'query.user')).toBe(true)
    // a comment ends at its first */
    expect(changesSessionState('/* a */ x */ SELECT 1', 'query.user')).toBe(true)
  })

  it("the place of a syntax error, in a message of many near '", () => {
    const message = "near '".repeat(20_000)
    expect(fast(() => mysqlSyntaxErrorPosition(message, 'SELECT'))).toBeNull()
    expect(
      fast(() => mysqlSyntaxErrorPosition(`${"near '".repeat(20_000)}x' at line 1`, 'SELECT 1')),
    ).toBeNull()
    expect(
      mysqlSyntaxErrorPosition(
        "You have an error in your SQL syntax; check the manual near 'FROM' at line 2",
        'SELECT\n1 FROM',
      ),
    ).toBe(9)
    expect(mysqlSyntaxErrorPosition("syntax to use near '' at line 1", 'SELECT')).toBe(6)
    // the text runs to the last ' at line
    expect(mysqlSyntaxErrorPosition("near 'a' at line 9' at line 1", "x a' at line 9")).toBe(2)
  })
})
