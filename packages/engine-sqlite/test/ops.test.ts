import { describe, expect, it } from 'vitest'
import { deriveSqliteCapabilities } from '../src/server/capabilities.ts'
import { CsvError, DEFAULT_DIALECT, csvRecord, readCsv } from '../src/server/csv.ts'
import { sqliteLiteral } from '../src/server/dump.ts'
import { sqliteRealText } from '../src/server/values.ts'

const PORTS = new Set([
  'queryLanguage',
  'sqlLanguage',
  'definitions',
  'nativeDump',
  'maintenance',
  'settings',
] as const)

async function records(text: string | string[], dialect = DEFAULT_DIALECT) {
  async function* pieces() {
    for (const p of Array.isArray(text) ? text : [text]) yield p
  }
  const out: (string | null)[][] = []
  for await (const r of readCsv(pieces(), dialect)) out.push(r)
  return out
}

describe('capabilities of a connection', () => {
  it('a writable file has the transfers both ways', () => {
    const keys = deriveSqliteCapabilities({ readOnly: false, file: true }, PORTS)
    expect(keys).toEqual(
      expect.arrayContaining([
        'export.nativeDump',
        'export.bulk',
        'export.file',
        'import.nativeDump',
        'import.bulk',
      ]),
    )
  })

  it('a read-only file is exported and copied, never imported into', () => {
    const keys = deriveSqliteCapabilities({ readOnly: true, file: true }, PORTS)
    expect(keys).toEqual(expect.arrayContaining(['export.nativeDump', 'export.bulk', 'export.file']))
    expect(keys).not.toContain('import.nativeDump')
    expect(keys).not.toContain('import.bulk')
    expect(keys).not.toContain('edit.rows')
    expect(keys).toEqual(expect.arrayContaining(['maintenance', 'settings']))
    expect(keys).not.toContain('settings.write')
  })

  it('the session of the server itself has no file to transfer', () => {
    const keys = deriveSqliteCapabilities({ readOnly: false, file: false }, PORTS)
    for (const k of [
      'export.nativeDump',
      'export.bulk',
      'export.file',
      'import.nativeDump',
      'import.bulk',
      'settings',
    ])
      expect(keys).not.toContain(k)
    // the maintenance section of a database's page follows the server's capabilities
    expect(keys).toContain('maintenance')
  })

  it('without the port, none of them', () => {
    const keys = deriveSqliteCapabilities(
      { readOnly: false, file: true },
      new Set(['queryLanguage', 'sqlLanguage']),
    )
    expect(keys.filter((k) => k.startsWith('export.') || k.startsWith('import.'))).toEqual([])
  })
})

describe('values as SQL constants', () => {
  it('keeps the class and the exact value', () => {
    expect(sqliteLiteral(null)).toBe('NULL')
    expect(sqliteLiteral(9223372036854775807n)).toBe('9223372036854775807')
    expect(sqliteLiteral(22.05)).toBe('22.05')
    expect(sqliteLiteral(3 * 7.35)).toBe('22.049999999999997')
    expect(sqliteLiteral(3)).toBe('3.0')
    expect(sqliteLiteral(-0)).toBe('-0.0')
    expect(sqliteLiteral(1e300)).toBe('1e+300')
    expect(sqliteLiteral(Number.POSITIVE_INFINITY)).toBe('9.0e+999')
    expect(sqliteLiteral(Number.NEGATIVE_INFINITY)).toBe('-9.0e+999')
    expect(sqliteLiteral("it's")).toBe("'it''s'")
    expect(sqliteLiteral(new Uint8Array([0, 255, 16]))).toBe("X'00ff10'")
    expect(sqliteLiteral(new Uint8Array([]))).toBe("X''")
  })

  it('a REAL is shown with the shortest digits that read back as it, as MySQL and PostgreSQL show a double', () => {
    for (const n of [22.05, 0.1, 0.1 + 0.2, 3 * 7.35, 1 / 3, 123456789.125, 5e-324, 1.7976931348623157e308]) {
      const t = sqliteRealText(n)
      expect(Number(t)).toBe(n)
      // no shorter text reads back as the same double
      const digits = t
        .replace(/^-|e.*$/g, '')
        .replace('.', '')
        .replace(/^0+/, '').length
      if (digits > 1) expect(Number(Number(n).toPrecision(digits - 1))).not.toBe(n)
    }
    expect(sqliteRealText(22.05)).toBe('22.05')
    expect(sqliteRealText(0.1 + 0.2)).toBe('0.30000000000000004')
  })
})

describe('CSV', () => {
  it('reads quotes, doubled quotes, line breaks in fields, CRLF and a last line without one', async () => {
    expect(await records('a,b\r\n"x, y","say ""hi""\nthere"\n1,\n2,""\n3')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"\nthere'],
      ['1', null],
      ['2', ''],
      ['3'],
    ])
  })

  it('reads a record cut between pieces anywhere', async () => {
    const text = 'id,name\n1,"a ""b"" c"\r\n2,"x\r\ny"\n'
    const whole = await records(text)
    for (let at = 1; at < text.length; at++)
      expect(await records([text.slice(0, at), text.slice(at)])).toEqual(whole)
  })

  it('takes another delimiter, quote, escape and NULL text', async () => {
    const dialect = { delimiter: ';', quote: "'", escape: '\\', nullString: 'NULL' }
    expect(await records("1;'a\\'b';NULL;'NULL'\n", dialect)).toEqual([['1', "a'b", null, 'NULL']])
  })

  it('refuses an unclosed quote and text after a closing quote', async () => {
    await expect(records('"open\n')).rejects.toBeInstanceOf(CsvError)
    await expect(records('"a"b\n')).rejects.toBeInstanceOf(CsvError)
  })

  it('writes what it reads back', async () => {
    const values = [['plain', null, '', 'a,b', 'say "hi"', 'line\nbreak']]
    const text = values.map((v) => csvRecord(v, DEFAULT_DIALECT, false)).join('')
    expect(text).toBe('plain,,"","a,b","say ""hi""","line\nbreak"\n')
    expect(await records(text)).toEqual(values)
    expect(csvRecord(['1', null], DEFAULT_DIALECT, true)).toBe('"1",\n')
  })
})
