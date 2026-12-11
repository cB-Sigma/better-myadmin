import { describe, expect, it } from 'vitest'
import {
  KEYWORD_SOURCE,
  dollarQuote,
  keywordCategory,
  keywordNeedsAs,
  keywords,
  lex,
  quoteIdent,
  quoteIdentAlways,
  quoteLiteral,
  quoteNullable,
  quoteQualified,
  quoteQualifiedAlways,
} from '../src/index.ts'

describe('keywords', () => {
  it('has the list of the PostgreSQL release it was generated from', () => {
    expect(KEYWORD_SOURCE).toBe('PostgreSQL 19.0 (REL_19_0)')
    expect(keywords()).toHaveLength(499)
  })

  it('knows the category of a keyword in any case', () => {
    expect(keywordCategory('select')).toBe('reserved')
    expect(keywordCategory('SELECT')).toBe('reserved')
    expect(keywordCategory('between')).toBe('colName')
    expect(keywordCategory('authorization')).toBe('typeFuncName')
    expect(keywordCategory('name')).toBe('unreserved')
    expect(keywordCategory('users')).toBeUndefined()
    expect(keywordCategory('constructor')).toBeUndefined()
    expect(keywordCategory('toString')).toBeUndefined()
  })

  it('knows which keywords need AS as a column label', () => {
    expect(keywordNeedsAs('year')).toBe(true)
    expect(keywordNeedsAs('select')).toBe(false)
    expect(keywordNeedsAs('users')).toBe(false)
  })
})

describe('quoteIdent', () => {
  it('leaves plain lower-case names bare', () => {
    expect(quoteIdent('a')).toBe('a')
    expect(quoteIdent('_x')).toBe('_x')
    expect(quoteIdent('order_items2')).toBe('order_items2')
  })

  it('quotes what would not read back as the same name', () => {
    expect(quoteIdent('A')).toBe('"A"')
    expect(quoteIdent('a b')).toBe('"a b"')
    expect(quoteIdent('1a')).toBe('"1a"')
    expect(quoteIdent('a$b')).toBe('"a$b"')
    expect(quoteIdent('é')).toBe('"é"')
    expect(quoteIdent('a-b')).toBe('"a-b"')
  })

  it('doubles embedded double quotes', () => {
    expect(quoteIdent('a"b')).toBe('"a""b"')
    expect(quoteIdentAlways('"')).toBe('""""')
  })

  it('quotes keywords except unreserved ones, as quote_ident does', () => {
    expect(quoteIdent('select')).toBe('"select"')
    expect(quoteIdent('user')).toBe('"user"')
    expect(quoteIdent('int')).toBe('"int"')
    expect(quoteIdent('between')).toBe('"between"')
    expect(quoteIdent('authorization')).toBe('"authorization"')
    expect(quoteIdent('name')).toBe('name')
    expect(quoteIdent('repack')).toBe('repack')
  })

  it('gives a name the lexer reads back as one token', () => {
    for (const name of ['a', 'A b', 'select', 'a"b', 'é$', '--', "it's"]) {
      const tokens = lex(quoteIdent(name))
      expect(tokens).toHaveLength(1)
      expect(['identifier', 'keyword', 'quotedIdentifier']).toContain(tokens[0]?.kind)
    }
  })

  it('always quotes on request', () => {
    expect(quoteIdentAlways('a')).toBe('"a"')
  })

  it('rejects an empty name', () => {
    expect(() => quoteIdent('')).toThrow(RangeError)
    expect(() => quoteIdentAlways('')).toThrow(RangeError)
  })

  it('rejects a NUL character', () => {
    expect(() => quoteIdent('a\0b')).toThrow(RangeError)
    expect(() => quoteIdentAlways('a\0b')).toThrow(RangeError)
  })
})

describe('quoteQualified', () => {
  it('quotes each part as it needs', () => {
    expect(quoteQualified('public', 'users')).toBe('public.users')
    expect(quoteQualified('My Schema', 'order', 'id')).toBe('"My Schema"."order".id')
    expect(quoteQualified('a.b', 'c')).toBe('"a.b".c')
    expect(quoteQualified('t')).toBe('t')
  })

  it('quotes every part on request', () => {
    expect(quoteQualifiedAlways('public', 'users')).toBe('"public"."users"')
  })

  it('needs a part', () => {
    expect(() => quoteQualified()).toThrow(RangeError)
    expect(() => quoteQualifiedAlways()).toThrow(RangeError)
  })
})

describe('quoteLiteral', () => {
  it('doubles single quotes', () => {
    expect(quoteLiteral('abc')).toBe("'abc'")
    expect(quoteLiteral("it's")).toBe("'it''s'")
    expect(quoteLiteral('')).toBe("''")
    expect(quoteLiteral("'")).toBe("''''")
  })

  it('leaves backslashes alone with standard_conforming_strings on', () => {
    expect(quoteLiteral('a\\b')).toBe("'a\\b'")
    expect(quoteLiteral('a\\b', { standardConformingStrings: true })).toBe("'a\\b'")
    expect(quoteLiteral("\\'")).toBe("'\\'''")
  })

  it('writes an escape string for a backslash with standard_conforming_strings off', () => {
    expect(quoteLiteral('a\\b', { standardConformingStrings: false })).toBe("E'a\\\\b'")
    expect(quoteLiteral("\\'", { standardConformingStrings: false })).toBe("E'\\\\'''")
    // no backslash: the plain form reads the same either way
    expect(quoteLiteral("it's", { standardConformingStrings: false })).toBe("'it''s'")
  })

  it('gives a constant the lexer reads back as one string under the same setting', () => {
    const values = ['', "'", '\\', "\\'", "a\\' ; drop table t; --", '$$', 'line\nbreak', "''\\\\''"]
    for (const standardConformingStrings of [true, false]) {
      for (const value of values) {
        const tokens = lex(quoteLiteral(value, { standardConformingStrings }), { standardConformingStrings })
        expect(tokens).toHaveLength(1)
        expect(tokens[0]).toMatchObject({ kind: 'string' })
        expect(tokens[0]?.unterminated).toBeUndefined()
      }
    }
  })

  it('rejects a NUL character', () => {
    expect(() => quoteLiteral('a\0')).toThrow(RangeError)
  })

  it('writes NULL for null', () => {
    expect(quoteNullable(null)).toBe('NULL')
    expect(quoteNullable('NULL')).toBe("'NULL'")
    expect(quoteNullable('a\\', { standardConformingStrings: false })).toBe("E'a\\\\'")
  })
})

describe('dollarQuote', () => {
  it('uses the empty tag when the body allows it', () => {
    expect(dollarQuote('select 1')).toBe('$$select 1$$')
    expect(dollarQuote('')).toBe('$$$$')
  })

  it('chooses a tag the body does not contain', () => {
    expect(dollarQuote('a $$ b')).toBe('$body$a $$ b$body$')
    expect(dollarQuote('a $$ $body$ b')).toBe('$body1$a $$ $body$ b$body1$')
    expect(dollarQuote('a $$ $body$ $body1$ b')).toBe('$body2$a $$ $body$ $body1$ b$body2$')
  })

  it('does not let the end of the body join the closing delimiter', () => {
    expect(dollarQuote('costs $')).toBe('$body$costs $$body$')
    expect(dollarQuote('costs $body')).toBe('$$costs $body$$')
  })

  it('starts from the tag it is given', () => {
    expect(dollarQuote('x', 'fn')).toBe('$fn$x$fn$')
    expect(dollarQuote('$fn$', 'fn')).toBe('$fn0$$fn$$fn0$')
  })

  it('rejects a tag that cannot be one', () => {
    expect(() => dollarQuote('x', '1a')).toThrow(RangeError)
    expect(() => dollarQuote('x', 'a$b')).toThrow(RangeError)
    expect(() => dollarQuote('x', 'a b')).toThrow(RangeError)
    expect(() => dollarQuote('a\0')).toThrow(RangeError)
  })

  it('gives a constant the lexer reads back as one dollar-quoted string', () => {
    for (const body of [
      '',
      'x',
      '$',
      '$$',
      'a $$ b',
      '$body$',
      'costs $',
      'costs $body',
      "it's; --",
      '$body$ $$ $body',
    ]) {
      const tokens = lex(dollarQuote(body))
      expect(tokens).toHaveLength(1)
      expect(tokens[0]).toMatchObject({ kind: 'dollarString' })
      expect(tokens[0]?.unterminated).toBeUndefined()
    }
  })
})
