import { describe, expect, it } from 'vitest'
import { publicationTable } from '../src/server/admin/replication-actions.ts'

/** Runs `f` and fails when it took longer than `ms`: the inputs below took seconds with the regex it replaces. */
function fast<T>(f: () => T, ms = 1000): T {
  const start = performance.now()
  const out = f()
  expect(performance.now() - start).toBeLessThan(ms)
  return out
}

describe('a table of a publication read in linear time', () => {
  it('a long line that is not of that shape', () => {
    expect(fast(() => publicationTable(`a${' '.repeat(100_000)}x`))).toBe(`TABLE "a${' '.repeat(100_000)}x"`)
    expect(fast(() => publicationTable(`a${' WHERE ('.repeat(20_000)}x`))).toMatch(/^TABLE "a WHERE \(/)
    expect(fast(() => publicationTable(`a${' WHERE ('.repeat(20_000)})`))).toMatch(/^TABLE a WHERE \(/)
    expect(fast(() => publicationTable(`a${' ('.repeat(30_000)})`))).toMatch(/^TABLE a \("\(/)
  })

  it('reads the shapes it did', () => {
    expect(publicationTable('app.orders')).toBe('TABLE app.orders')
    expect(publicationTable('Order Lines')).toBe('TABLE "Order Lines"')
    expect(publicationTable('app.orders (id, total) WHERE (total > 0)')).toBe(
      'TABLE app.orders (id, total) WHERE (total > 0)',
    )
    expect(publicationTable('t(a)')).toBe('TABLE t (a)')
    expect(publicationTable('t where (a in (1, 2))')).toBe('TABLE t WHERE (a in (1, 2))')
    expect(publicationTable('t (a)\n\tWHERE\n(b) WHERE (c)')).toBe('TABLE t (a) WHERE (b) WHERE (c)')
    expect(() => publicationTable('(a)')).toThrow(/Not a table/)
    expect(() => publicationTable('t (a,)')).toThrow(/empty column/)
    expect(() => publicationTable('a.b.c')).toThrow(/schema\.name/)
  })
})
