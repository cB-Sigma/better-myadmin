import { describe, expect, it } from 'vitest'
import {
  escapeLike,
  quoteBinary,
  quoteConstant,
  quoteConstantOrNull,
  quoteName,
  quoteQualifiedName,
  unquoteName,
} from '../src/index.ts'

describe('quoting', () => {
  it('brackets a name and doubles closing brackets', () => {
    expect(quoteName('orders')).toBe('[orders]')
    expect(quoteName('a]b')).toBe('[a]]b]')
    expect(quoteName('a[b"c\'d')).toBe('[a[b"c\'d]')
    expect(quoteName('*')).toBe('[*]')
    expect(quoteName('select')).toBe('[select]')
  })

  it('refuses a name the server cannot store', () => {
    expect(() => quoteName('')).toThrow(RangeError)
    expect(() => quoteName('a\0b')).toThrow(RangeError)
    expect(() => quoteName('x'.repeat(129))).toThrow(RangeError)
    expect(quoteName('x'.repeat(128))).toHaveLength(130)
  })

  it('qualifies with every part bracketed', () => {
    expect(quoteQualifiedName('shop', 'dbo', 'order lines')).toBe('[shop].[dbo].[order lines]')
    expect(() => quoteQualifiedName()).toThrow(RangeError)
  })

  it('writes a Unicode constant with quotes doubled and nothing else escaped', () => {
    expect(quoteConstant("it's")).toBe("N'it''s'")
    expect(quoteConstant('a\\b\n%_')).toBe("N'a\\b\n%_'")
    expect(quoteConstant('')).toBe("N''")
    expect(() => quoteConstant('a\0')).toThrow(RangeError)
    expect(quoteConstantOrNull(null)).toBe('NULL')
    expect(quoteConstantOrNull('x')).toBe("N'x'")
  })

  it('writes bytes as a binary constant', () => {
    expect(quoteBinary(new Uint8Array([0, 1, 255]))).toBe('0x0001ff')
    expect(quoteBinary(new Uint8Array())).toBe('0x')
  })

  it('escapes the wildcards of LIKE', () => {
    expect(escapeLike('50%_[a]')).toBe('50[%][_][[]a]')
  })

  it('reads a name back from its token', () => {
    expect(unquoteName('[a]]b]')).toBe('a]b')
    expect(unquoteName('"a""b"')).toBe('a"b')
    expect(unquoteName('plain')).toBe('plain')
    for (const name of ['a]b', 'x y', ']', '[']) expect(unquoteName(quoteName(name))).toBe(name)
  })
})
