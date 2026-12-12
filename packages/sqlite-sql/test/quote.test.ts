import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  escapeSqliteLike,
  quoteBlob,
  quoteSqliteName,
  quoteSqliteQualifiedName,
  quoteSqliteString,
  quoteSqliteStringOrNull,
  unquoteSqliteName,
} from '../src/index.ts'

describe('quoting', () => {
  it('quotes a name and refuses what is none', () => {
    expect(quoteSqliteName('a')).toBe('"a"')
    expect(quoteSqliteName('we"ird')).toBe('"we""ird"')
    expect(quoteSqliteName('*')).toBe('"*"')
    expect(() => quoteSqliteName('')).toThrow(RangeError)
    expect(() => quoteSqliteName('a\0b')).toThrow(RangeError)
    expect(quoteSqliteQualifiedName('main', 'a.b')).toBe('"main"."a.b"')
    expect(() => quoteSqliteQualifiedName()).toThrow(RangeError)
  })

  it('reads a name back from any of its forms', () => {
    expect(unquoteSqliteName('"a""b"')).toBe('a"b')
    expect(unquoteSqliteName('`a``b`')).toBe('a`b')
    expect(unquoteSqliteName('[a b]')).toBe('a b')
    expect(unquoteSqliteName("'a''b'")).toBe("a'b")
    expect(unquoteSqliteName('plain')).toBe('plain')
    expect(unquoteSqliteName('"')).toBe('"')
  })

  it('writes constants SQLite reads back as the value', () => {
    const db = new DatabaseSync(':memory:')
    try {
      const read = (sql: string) => Object.values(db.prepare(`SELECT ${sql} AS v`).get() ?? {})[0]
      // read as bytes: the driver hands text out only up to its first NUL character
      for (const value of ['plain', "it's", '', 'a\\b', 'ünï ☃ 𝄞', 'nul\0inside', '\0', 'line\nbreak'])
        expect(
          Buffer.from(read(`CAST(${quoteSqliteString(value)} AS BLOB)`) as Uint8Array).toString('utf8'),
          JSON.stringify(value),
        ).toBe(value)
      expect(quoteSqliteStringOrNull(null)).toBe('NULL')
      expect(read(quoteBlob(new Uint8Array([0, 255, 39])))).toEqual(new Uint8Array([0, 255, 39]))
      expect(read(quoteBlob(new Uint8Array()))).toEqual(new Uint8Array())
      const name = 'co"l `um\'n\\x %'
      db.exec(`CREATE TABLE t(${quoteSqliteName(name)})`)
      expect(db.prepare('SELECT name FROM pragma_table_info(?)').get('t')?.name).toBe(name)
      // the characters of a pattern are text behind the escape character
      const like = (value: string, text: string) =>
        read(
          `${quoteSqliteString(value)} LIKE ${quoteSqliteString(`%${escapeSqliteLike(text)}%`)} ESCAPE '\\'`,
        )
      expect(like('50% off', '%')).toBe(1)
      expect(like('50 off', '%')).toBe(0)
      expect(like('a_b', '_')).toBe(1)
      expect(like('ab', '_')).toBe(0)
      expect(like('a\\b', '\\')).toBe(1)
    } finally {
      db.close()
    }
  })
})
