import { describe, expect, it } from 'vitest'
import { type Token, lexTsql } from '../src/index.ts'

const kinds = (text: string) => lexTsql(text).map((t) => `${t.kind}:${t.text}`)
const sig = (text: string) =>
  lexTsql(text)
    .filter((t) => t.kind !== 'whitespace')
    .map((t) => `${t.kind}:${t.text}`)

describe('lex', () => {
  it('returns every character of the input in one token', () => {
    const samples = [
      'SELECT N\'a\'\'b\', [x]]y], "q""r" -- c\n/* a /* b */ c */ FROM t WHERE a>=1.5e-3 AND b=0xFF;',
      '',
      '   \n\t',
      "'open",
      '/* open',
      '[open',
      '"open',
      'a.b..c @@ROWCOUNT #t ##g @x $1.50 $action ünï 𝄞',
    ]
    for (const text of samples) {
      const tokens = lexTsql(text)
      expect(tokens.map((t) => t.text).join('')).toBe(text)
      let at = 0
      for (const t of tokens) {
        expect(t.start).toBe(at)
        expect(t.end).toBe(at + t.text.length)
        at = t.end
      }
    }
  })

  it('reads strings with doubled quotes and the N prefix', () => {
    expect(sig("'a''b' N'c' n'd' ''")).toEqual(["string:'a''b'", "string:N'c'", "string:n'd'", "string:''"])
    // N is a name when no quote follows
    expect(sig('N + Name')).toEqual(['word:N', 'punctuation:+', 'word:Name'])
  })

  it('reads a string, a quoted name and a bracketed name over line breaks', () => {
    expect(sig("'a\nGO\nb'")).toEqual(["string:'a\nGO\nb'"])
    expect(sig('"a\nGO\n""b"')).toEqual(['quoted:"a\nGO\n""b"'])
    expect(sig('[a\nGO\n]]b]')).toEqual(['bracketed:[a\nGO\n]]b]'])
  })

  it('takes a backslash as a character of a string', () => {
    expect(sig("'a\\' 'b'")).toEqual(["string:'a\\'", "string:'b'"])
  })

  it('nests block comments, as the server does', () => {
    expect(sig('/* a /* b */ c */ x')).toEqual(['blockComment:/* a /* b */ c */', 'word:x'])
    expect(sig('/* a */ x */')).toEqual(['blockComment:/* a */', 'word:x', 'punctuation:*', 'punctuation:/'])
  })

  it('ends a line comment at the line break and not at a quote', () => {
    expect(sig("-- it's\nx")).toEqual(["lineComment:-- it's", 'word:x'])
    expect(sig('-- a\r\nx')).toEqual(['lineComment:-- a\r', 'word:x'])
    expect(sig("'--' /* -- */ x")).toEqual(["string:'--'", 'blockComment:/* -- */', 'word:x'])
  })

  it('reads variables, temporary names and names with other letters as words', () => {
    expect(sig('@x @@ROWCOUNT #t ##g _a a$b ünï')).toEqual([
      'word:@x',
      'word:@@ROWCOUNT',
      'word:#t',
      'word:##g',
      'word:_a',
      'word:a$b',
      'word:ünï',
    ])
  })

  it('reads numbers: integers, decimals, exponents, binary constants and money', () => {
    expect(sig('1 1.5 .5 1e10 1.5E-3 0xFF 0x $1.50 1.')).toEqual([
      'number:1',
      'number:1.5',
      'number:.5',
      'number:1e10',
      'number:1.5E-3',
      'number:0xFF',
      'number:0x',
      'number:$1.50',
      'number:1.',
    ])
    // a name after a number is a name: 1e is not an exponent
    expect(sig('1e')).toEqual(['number:1', 'word:e'])
  })

  it('marks what the input ends inside', () => {
    const last = (text: string) => lexTsql(text).at(-1) as Token
    expect(last("x 'open").unterminated).toBe(true)
    expect(last('x /* open /* a */').unterminated).toBe(true)
    expect(last('x [open').unterminated).toBe(true)
    expect(last('x "open').unterminated).toBe(true)
    expect(last("x 'closed'").unterminated).toBeUndefined()
    expect(last('x -- to the end').unterminated).toBeUndefined()
  })

  it('counts lines and columns from one', () => {
    const tokens = lexTsql("a\n  b 'x\ny' c")
    const at = (text: string) => {
      const t = tokens.find((x) => x.text === text) as Token
      return [t.line, t.column]
    }
    expect(at('a')).toEqual([1, 1])
    expect(at('b')).toEqual([2, 3])
    expect(at("'x\ny'")).toEqual([2, 5])
    expect(at('c')).toEqual([3, 4])
  })

  it('keeps white space as tokens', () => {
    expect(kinds('a  b')).toEqual(['word:a', 'whitespace:  ', 'word:b'])
  })
})
