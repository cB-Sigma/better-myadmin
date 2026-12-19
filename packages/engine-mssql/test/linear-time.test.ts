import { describe, expect, it } from 'vitest'
import { parseXml } from '../src/server/admin/showplan.ts'
import { batchText } from '../src/server/dump.ts'
import { baseName } from '../src/server/types.ts'

/** Runs `f` and fails when it took longer than `ms`: the inputs below took seconds with the regexes they replace. */
function fast<T>(f: () => T, ms = 1000): T {
  const start = performance.now()
  const out = f()
  expect(performance.now() - start).toBeLessThan(ms)
  return out
}

describe('text from the server read in linear time', () => {
  it('a batch of a dump: the white space at its end, not a long run inside it', () => {
    const statement = `SELECT 1${' '.repeat(100_000)}x  \n\t `
    expect(fast(() => batchText(statement))).toBe(`SELECT 1${' '.repeat(100_000)}x\nGO\n`)
  })

  it('the base name of a type with many parentheses and a line break', () => {
    expect(fast(() => baseName(`${'('.repeat(100_000)}\n`))).toBe('')
    expect(baseName('NVarChar(max)')).toBe('nvarchar')
    expect(baseName('dbo.phone')).toBe('dbo.phone')
  })

  it('a showplan with what is not a tag: <? without ?>, a long name without =, an open comment', () => {
    expect(fast(() => parseXml('<?'.repeat(50_000))).children).toEqual([])
    expect(fast(() => parseXml(`<a ${'b'.repeat(100_000)}/>`)).children).toEqual([])
    expect(fast(() => parseXml(`<a b="${'<a b="'.repeat(20_000)}`)).children).toEqual([])
    expect(fast(() => parseXml('<!--'.repeat(50_000))).children).toEqual([])
    expect(fast(() => parseXml(`<a${' '.repeat(100_000)}x`)).children).toEqual([])
  })

  it('a showplan is still read as before: declarations, comments, attributes, nesting', () => {
    const doc = parseXml(
      `<?xml version="1.0"?><!-- a <b> comment --><p:Plan xmlns:p="urn:x" Version = '1.5'><Op Name="a &lt; b" Rows="2"/><Op Name="c"><Leaf/></Op></p:Plan>`,
    )
    expect(doc.children).toEqual([
      {
        name: 'Plan',
        attrs: { Version: '1.5' },
        children: [
          { name: 'Op', attrs: { Name: 'a < b', Rows: '2' }, children: [] },
          { name: 'Op', attrs: { Name: 'c' }, children: [{ name: 'Leaf', attrs: {}, children: [] }] },
        ],
      },
    ])
  })
})
