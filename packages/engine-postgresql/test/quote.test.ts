import { describe, expect, it } from 'vitest'
import { likeEscape, quoteIdent, quoteLiteral, quoteQualified } from '../src/quote.ts'

describe('quoteIdent', () => {
  it('always quotes and doubles embedded quotes', () => {
    expect(quoteIdent('plain')).toBe('"plain"')
    expect(quoteIdent('select')).toBe('"select"')
    expect(quoteIdent('Mixed Case')).toBe('"Mixed Case"')
    expect(quoteIdent('a"b')).toBe('"a""b"')
    expect(quoteIdent('"; DROP TABLE x; --')).toBe('"""; DROP TABLE x; --"')
    expect(quoteIdent('')).toBe('""')
    expect(quoteIdent('ünï\n')).toBe('"ünï\n"')
  })
  it('refuses a NUL character', () => {
    expect(() => quoteIdent('a\0b')).toThrow(TypeError)
  })
  it('qualifies', () => {
    expect(quoteQualified('my schema', 'my"table')).toBe('"my schema"."my""table"')
  })
})

describe('quoteLiteral', () => {
  it('doubles quotes', () => {
    expect(quoteLiteral('')).toBe("''")
    expect(quoteLiteral("it's")).toBe("'it''s'")
    expect(quoteLiteral("' OR 1=1 --")).toBe("''' OR 1=1 --'")
  })
  it('uses the escape form when there is a backslash, so the setting does not matter', () => {
    expect(quoteLiteral('a\\b')).toBe("E'a\\\\b'")
    expect(quoteLiteral("\\'")).toBe("E'\\\\'''")
  })
  it('refuses a NUL character', () => {
    expect(() => quoteLiteral('a\0')).toThrow(TypeError)
  })
})

describe('likeEscape', () => {
  it('escapes the wildcard characters and the escape character', () => {
    expect(likeEscape('50%_off\\')).toBe('50\\%\\_off\\\\')
    expect(likeEscape('plain')).toBe('plain')
  })
})
