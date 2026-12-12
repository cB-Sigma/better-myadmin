import { describe, expect, it } from 'vitest'
import { isSqliteTrivia, lexSqlite, significant } from '../src/index.ts'

const kinds = (text: string) => lexSqlite(text).map((t) => `${t.kind}:${t.text}`)

describe('lexSqlite', () => {
  it('puts every character in exactly one token', () => {
    const text = `SELECT "a""b", [c d], \`e\`\`f\`, 'it''s', x'00ff' -- c\n/* d */ FROM t WHERE a->>'$.x' <> ?1 AND b = :n;`
    const tokens = lexSqlite(text)
    expect(tokens.map((t) => t.text).join('')).toBe(text)
    for (const t of tokens) expect(text.slice(t.start, t.end)).toBe(t.text)
    expect(tokens.filter((t) => t.unterminated)).toEqual([])
  })

  it('reads names, strings and blobs', () => {
    expect(
      kinds(`"a""b" [c;d] \`e\`\`f\` 'g''h' x'0A' X'0a'`).filter((k) => !k.startsWith('whitespace')),
    ).toEqual([
      'quoted:"a""b"',
      'bracketed:[c;d]',
      'backtick:`e``f`',
      "string:'g''h'",
      "blob:x'0A'",
      "blob:X'0a'",
    ])
  })

  it('reads comments as SQLite does', () => {
    expect(kinds('a -- b\nc')).toEqual([
      'word:a',
      'whitespace: ',
      'lineComment:-- b',
      'whitespace:\n',
      'word:c',
    ])
    // comments do not nest
    expect(kinds('/* /* */ x */')[0]).toBe('blockComment:/* /* */')
    // the closing pair is not the star of the opening one
    expect(kinds('/*/ x */ y')[0]).toBe('blockComment:/*/ x */')
    expect(kinds('/**/y')).toEqual(['blockComment:/**/', 'word:y'])
    // a comment that is never closed is the rest of the input, as for the parser
    const open = lexSqlite('a /* b; c')
    expect(open[open.length - 1]).toMatchObject({ kind: 'blockComment', text: '/* b; c' })
    expect(lexSqlite('a - b').some((t) => t.kind === 'lineComment')).toBe(false)
  })

  it('marks what the input ends inside of', () => {
    for (const text of ["'abc", '"abc', '`abc', '[abc', "x'00"]) {
      const tokens = lexSqlite(text)
      expect(tokens).toHaveLength(1)
      expect(tokens[0]?.unterminated).toBe(true)
    }
    expect(lexSqlite("'a'''")[0]?.unterminated).toBeUndefined()
  })

  it('reads numbers, variables and operators', () => {
    expect(kinds('1.5e+3 .5 0x1F 1_000 12abc')).toEqual([
      'number:1.5e+3',
      'whitespace: ',
      'number:.5',
      'whitespace: ',
      'number:0x1F',
      'whitespace: ',
      'number:1_000',
      'whitespace: ',
      'number:12abc',
    ])
    expect(kinds('?')).toEqual(['variable:?'])
    expect(kinds('?12 :a @b $c')).toEqual([
      'variable:?12',
      'whitespace: ',
      'variable::a',
      'whitespace: ',
      'variable:@b',
      'whitespace: ',
      'variable:$c',
    ])
    expect(kinds('a->>b||c<>d').filter((k) => k.startsWith('punct'))).toEqual([
      'punctuation:->>',
      'punctuation:||',
      'punctuation:<>',
    ])
  })

  it('reads a word of any script and a byte order mark as whitespace', () => {
    expect(kinds('﻿SELECT ünï_1$')).toEqual(['whitespace:﻿', 'word:SELECT', 'whitespace: ', 'word:ünï_1$'])
    // a vertical tab and a no-break space are not whitespace to SQLite
    expect(lexSqlite('a b')).toHaveLength(1)
    expect(lexSqlite('a\vb').map((t) => t.kind)).toEqual(['word', 'punctuation', 'word'])
  })

  it('gives the tokens the parser sees with their depth', () => {
    const sig = significant(lexSqlite('SELECT (a + (b)) /* c */ FROM "select"'))
    expect(sig.map((s) => `${s.depth}${s.token.text}`).join(' ')).toBe(
      '0SELECT 0( 1a 1+ 1( 2b 1) 0) 0FROM 0"select"',
    )
    expect(sig.map((s) => s.word).filter((w) => w !== '')).toEqual(['select', 'a', 'b', 'from'])
    expect(lexSqlite(' -- x\n/* y */').every(isSqliteTrivia)).toBe(true)
  })
})
