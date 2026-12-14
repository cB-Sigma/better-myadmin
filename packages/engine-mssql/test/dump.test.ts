/**
 * The parts of export and import that need no server: CSV and text both ways, the batches of a
 * script that arrives in pieces, the order of objects, the constants a dump writes and its options.
 */
import { splitBatches } from '@bettermyadmin/mssql-sql'
import { describe, expect, it } from 'vitest'
import {
  type DelimitedFormat,
  decodeText,
  delimitedDefaults,
  dependencyOrder,
  dumpSettings,
  literalOf,
  mssqlCopyByDump,
  mssqlDumpScope,
  readRecords,
  streamBatches,
  unicodeLiteral,
  valueExpression,
  writeRecord,
} from '../src/server/index.ts'

async function* inPieces(text: string, size: number): AsyncIterable<string> {
  for (let i = 0; i < text.length; i += size) yield text.slice(i, i + size)
}
const collect = async <T>(it: AsyncIterable<T>): Promise<T[]> => {
  const out: T[] = []
  for await (const x of it) out.push(x)
  return out
}
const records = (f: DelimitedFormat, text: string, size = 1) => collect(readRecords(f, inPieces(text, size)))

describe('CSV and text', () => {
  const csv = delimitedDefaults('csv')
  const tsv = delimitedDefaults('text')
  const values = ['plain', 'a,b', 'say "hi"', 'two\r\nlines', '', null, ' spaced ', 'back\\slash\ttab']

  it('reads back what it writes, NULL and the empty string apart, in any pieces', async () => {
    for (const f of [
      csv,
      tsv,
      { ...csv, delimiter: ';', quote: "'", escape: '\\' },
      { ...csv, forceQuote: true },
    ]) {
      const text = writeRecord(f, ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8']) + writeRecord(f, values)
      for (const size of [1, 2, 5, 1000]) {
        const got = await records({ ...f, header: true }, text, size)
        expect(got, `${f.format} ${f.delimiter} ${size}`).toEqual([values])
      }
    }
  })

  it('writes CSV the way RFC 4180 does', () => {
    expect(writeRecord(csv, ['a', 'b,c', 'd"e', null, ''])).toBe('a,"b,c","d""e",,""\n')
    expect(writeRecord(tsv, ['a\tb', 'c\nd', null, '\\'])).toBe('a\\tb\tc\\nd\t\\N\t\\\\\n')
  })

  it('reads CRLF, a last line without a break, and a NULL string of its own', async () => {
    expect(await records({ ...csv, header: false }, 'a,b\r\nc,"d\r\ne"')).toEqual([
      ['a', 'b'],
      ['c', 'd\r\ne'],
    ])
    expect(await records({ ...csv, header: false, nullString: 'NULL' }, 'NULL,"NULL",\n')).toEqual([
      [null, 'NULL', ''],
    ])
    expect(await records({ ...tsv }, 'a\\,b\t\\N\n\\.\nignored\n')).toEqual([['a,b', null]])
  })

  it('refuses a quote that is not closed, and text after a closing quote', async () => {
    await expect(records({ ...csv, header: false }, 'a,"b\n')).rejects.toThrow(/not closed/)
    await expect(records({ ...csv, header: false }, '"a"b\n')).rejects.toThrow(/followed by more text/)
  })
})

describe('the batches of a script that arrives in pieces', () => {
  const script = [
    '/* header */',
    'CREATE TABLE t (s nvarchar(20))',
    'GO',
    "INSERT t VALUES (N'x",
    'GO',
    "y')",
    'go 3',
    '  GO  -- spaced',
    'SELECT 1',
    'GO 0',
    'SELECT 2 /* GO',
    'GO */',
    'GO 1',
    'SELECT 3',
  ].join('\n')

  it('cuts where splitBatches cuts the whole, with the lines of the whole', async () => {
    const whole = splitBatches(script, { keepComments: true })
      .filter((b) => b.repeat > 0)
      .map((b) => ({ text: b.text, line: b.line, repeat: b.repeat }))
    for (const size of [1, 2, 3, 4, 7, 13, 10000]) {
      expect(await collect(streamBatches(inPieces(script, size))), `pieces of ${size}`).toEqual(whole)
    }
  })

  it('waits for the line break of a GO line before it counts', async () => {
    async function* two(): AsyncIterable<string> {
      yield 'SELECT 1\nGO 1'
      yield '2\nSELECT 2\n'
    }
    expect(await collect(streamBatches(two()))).toEqual([
      { text: 'SELECT 1', line: 1, repeat: 12 },
      { text: 'SELECT 2', line: 3, repeat: 1 },
    ])
  })

  it('reads UTF-8 and UTF-16 by their byte order marks', async () => {
    async function* bytes(b: number[]): AsyncIterable<Uint8Array> {
      for (const x of b) yield new Uint8Array([x])
    }
    expect((await collect(decodeText(bytes([0xef, 0xbb, 0xbf, 0xc3, 0xa9])))).join('')).toBe('é')
    expect((await collect(decodeText(bytes([0xff, 0xfe, 0xe9, 0x00])))).join('')).toBe('é')
    expect((await collect(decodeText(bytes([0xfe, 0xff, 0x00, 0xe9])))).join('')).toBe('é')
    expect((await collect(decodeText(bytes([0xe9]), 'latin1'))).join('')).toBe('é')
    await expect(collect(decodeText(bytes([1]), 'no-such-charset'))).rejects.toThrow(/no character set/)
  })
})

describe('what a dump writes', () => {
  it('orders objects after what they need, and breaks a cycle by age', () => {
    const items = ['1', '2', '3', '4'].map((id) => ({ id }))
    expect(
      dependencyOrder(items, [
        ['1', '3'],
        ['3', '2'],
      ]).map((x) => x.id),
    ).toEqual(['2', '3', '1', '4'])
    expect(
      dependencyOrder(items, [
        ['1', '2'],
        ['2', '1'],
        ['3', '9'],
      ]).map((x) => x.id),
    ).toEqual(['3', '4', '1', '2'])
  })

  it('writes constants the server reads back exactly', () => {
    expect(unicodeLiteral("it's")).toBe("N'it''s'")
    expect(unicodeLiteral('a\0b\0')).toBe("CONVERT(nvarchar(max), N'a' + NCHAR(0) + N'b' + NCHAR(0) + N'')")
    expect(literalOf('binary', [''])).toBe('0x')
    expect(literalOf('raw', [null])).toBe('NULL')
    expect(literalOf({ cast: 'geometry' }, ['0x01'])).toBe('CAST(0x01 AS geometry)')
    expect(literalOf('variant', ['2020-01-01 00:00:00.0000000', 'datetime2', '8', '27', '7'])).toBe(
      "CAST(CAST(N'2020-01-01 00:00:00.0000000' AS datetime2(7)) AS sql_variant)",
    )
    expect(literalOf('variant', ['0x0102', 'varbinary', '10', '0', '0'])).toBe(
      'CAST(CAST(0x0102 AS varbinary(10)) AS sql_variant)',
    )
    expect(valueExpression('f', 'float', null)).toEqual({ select: ['[f]'], kind: 'float' })
    expect(literalOf('float', [0.1])).toBe('1.0000000000000001e-1')
    expect(literalOf('real', [Math.fround(0.1)])).toBe('1.0000000149011612e-1')
    expect(literalOf('float', [Number.MIN_VALUE * 2 ** 52])).toBe('2.2250738585072014e-308')
    expect(literalOf('float', [null])).toBe('NULL')
    expect(valueExpression('v', 'sql_variant', null, false).select[0]).toContain('CONVERT(float, [v]), 2)')
    expect(valueExpression('d', 'datetime', null).select[0]).toContain(', 126)')
  })

  it('reads its options, and refuses what does not go together', () => {
    expect(dumpSettings({})).toMatchObject({ content: 'all', identityInsert: true, rowsPerInsert: 100 })
    expect(() => dumpSettings({ content: 'all', delete: 'true' })).toThrow(/data-only/)
    expect(() => dumpSettings({ content: 'data', drop: 'true' })).toThrow(/structure/)
    expect(() => dumpSettings({ rowsPerInsert: '0' })).toThrow(/between 1 and 1000/)
    expect(() => dumpSettings({ content: 'everything' })).toThrow(/no value/)
    expect(mssqlCopyByDump('structure')).toEqual({ content: 'schema' })
    expect(mssqlCopyByDump('data')).toEqual({ content: 'data' })
    expect(mssqlCopyByDump('structure_and_data')).toEqual({ content: 'all' })
  })

  it('takes the database of its connection, its schemas or their objects', () => {
    const s = { database: 'shop' }
    const r = (...path: [string, string][]) => ({
      server: 1,
      path: path.map(([kind, name]) => ({ kind, name })),
    })
    expect(mssqlDumpScope(s, []).whole).toBe(true)
    expect(mssqlDumpScope(s, [r(['database', 'shop'], ['schema', 'app'])]).schemas).toEqual(new Set(['app']))
    expect(mssqlDumpScope(s, [r(['database', 'shop'], ['schema', 'app'], ['table', 't'])]).objects).toEqual([
      { schema: 'app', kind: 'table', name: 't' },
    ])
    expect(() => mssqlDumpScope(s, [r(['database', 'other'])])).toThrow(/connection of its own/)
    expect(() => mssqlDumpScope(s, [r(['database', 'shop'], ['schema', 'app'], ['index', 'i'])])).toThrow(
      /cannot be exported/,
    )
  })
})
