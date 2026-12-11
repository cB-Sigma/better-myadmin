import { describe, expect, it } from 'vitest'
import { type LexOptions, lex, psqlCommandArguments, psqlCommandName } from '../src/index.ts'

/** kind:text of every token that is not whitespace */
const kinds = (sql: string, options?: LexOptions) =>
  lex(sql, options)
    .filter((t) => t.kind !== 'whitespace')
    .map((t) => `${t.kind}:${t.text}`)
const texts = (sql: string, options?: LexOptions) =>
  lex(sql, options)
    .filter((t) => t.kind !== 'whitespace')
    .map((t) => t.text)

describe('lex', () => {
  it('covers every character of the input', () => {
    const sql = "SELECT a,\n  'b' -- c\n FROM t /* d */ WHERE x = $1;\n"
    const tokens = lex(sql)
    expect(tokens.map((t) => t.text).join('')).toBe(sql)
    let offset = 0
    for (const t of tokens) {
      expect(t.start).toBe(offset)
      offset = t.end
    }
    expect(offset).toBe(sql.length)
  })

  it('reports 1-based lines and columns, for LF, CRLF and CR line ends', () => {
    const at = (sql: string, text: string) => {
      const t = lex(sql).find((token) => token.text === text)!
      return [t.line, t.column]
    }
    expect(at('select 1,\n  two', 'two')).toEqual([2, 3])
    expect(at('select 1,\r\n  two,\r\nthree', 'three')).toEqual([3, 1])
    expect(at('a\rb', 'b')).toEqual([2, 1])
    expect(at("select 'x\ny', z", 'z')).toEqual([2, 5])
    expect(at('/* a\n\n b */ c', 'c')).toEqual([3, 7])
  })

  it('tells keywords from identifiers, with the keyword class', () => {
    const tokens = lex('SELECT foo FROM "from" WHERE between AND json_table').filter(
      (t) => t.kind !== 'whitespace',
    )
    expect(tokens.map((t) => [t.kind, t.category])).toEqual([
      ['keyword', 'reserved'],
      ['identifier', undefined],
      ['keyword', 'reserved'],
      ['quotedIdentifier', undefined],
      ['keyword', 'reserved'],
      ['keyword', 'colName'],
      ['keyword', 'reserved'],
      ['keyword', 'colName'],
    ])
    expect(lex('abort')[0]!.category).toBe('unreserved')
    expect(lex('ILIKE')[0]!.category).toBe('typeFuncName')
  })

  it('reads identifiers with $, digits and non-ASCII letters', () => {
    expect(kinds('a$b c1 _x déjà_vu 名前')).toEqual([
      'identifier:a$b',
      'identifier:c1',
      'identifier:_x',
      'identifier:déjà_vu',
      'identifier:名前',
    ])
    // a $ inside a name does not start a dollar quote
    expect(kinds('foo$$bar$$')).toEqual(['identifier:foo$$bar$$'])
  })

  it('reads quoted identifiers', () => {
    expect(kinds('"a b" "say ""hi""" U&"d\\0061t" u&"x"')).toEqual([
      'quotedIdentifier:"a b"',
      'quotedIdentifier:"say ""hi"""',
      'quotedIdentifier:U&"d\\0061t"',
      'quotedIdentifier:u&"x"',
    ])
    expect(lex('"open')[0]).toMatchObject({ kind: 'quotedIdentifier', unterminated: true })
    // a quoted identifier is not continued on the next line
    expect(texts('"a"\n"b"')).toEqual(['"a"', '"b"'])
  })

  it('reads string constants of every form', () => {
    expect(kinds("'it''s' E'a\\'b' e'\\\\' B'101' x'1F' N'n' U&'d\\0061t' u&'!0061' ")).toEqual([
      "string:'it''s'",
      "string:E'a\\'b'",
      "string:e'\\\\'",
      "string:B'101'",
      "string:x'1F'",
      "string:N'n'",
      "string:U&'d\\0061t'",
      "string:u&'!0061'",
    ])
    expect(lex("'open")[0]).toMatchObject({ kind: 'string', unterminated: true })
    expect(lex("E'open\\'")[0]).toMatchObject({ kind: 'string', unterminated: true })
  })

  it('treats a backslash in a plain string by standard_conforming_strings', () => {
    // on: the backslash is a character and the string ends at the next quote
    expect(texts("'a\\' , 'b'")).toEqual(["'a\\'", ',', "'b'"])
    // off: it escapes the quote
    expect(texts("'a\\' , 'x y'", { standardConformingStrings: false })).toEqual(["'a\\' , '", 'x', 'y', "'"])
    // E'…' always has escapes
    expect(texts("E'a\\' , ' x")).toEqual(["E'a\\' , '", 'x'])
  })

  it('joins strings continued on a following line into one constant', () => {
    expect(texts("select 'a'\n  'b'  \n\t'c' , 'd'")).toEqual(['select', "'a'\n  'b'  \n\t'c'", ',', "'d'"])
    // not on the same line
    expect(texts("'a' 'b'")).toEqual(["'a'", "'b'"])
    // a -- comment may sit between the parts
    expect(texts("'a' -- one\n -- two\n 'b'")).toEqual(["'a' -- one\n -- two\n 'b'"])
    // a block comment may not
    expect(texts("'a'\n/* x */ 'b'")).toEqual(["'a'", '/* x */', "'b'"])
    expect(texts("E'a\\''\n'b\\''")).toEqual(["E'a\\''\n'b\\''"])
    expect(texts("U&'a'\n'b' UESCAPE '!'")).toEqual(["U&'a'\n'b'", 'UESCAPE', "'!'"])
  })

  it('reads dollar-quoted strings', () => {
    expect(kinds("$$ a; 'b' $$ $fn$ $$ ; $x$ $fn$ $é1$x$é1$ $_$;$_$")).toEqual([
      "dollarString:$$ a; 'b' $$",
      'dollarString:$fn$ $$ ; $x$ $fn$',
      'dollarString:$é1$x$é1$',
      'dollarString:$_$;$_$',
    ])
    // the tag is case-sensitive
    expect(lex('$a$ x $A$ y')[0]).toMatchObject({
      kind: 'dollarString',
      unterminated: true,
      text: '$a$ x $A$ y',
    })
    // a tag cannot start with a digit: these are parameters
    expect(kinds('$1$2')).toEqual(['parameter:$1', 'parameter:$2'])
    expect(kinds('$1 $23 $ x')).toEqual(['parameter:$1', 'parameter:$23', 'error:$', 'identifier:x'])
    // an unfinished delimiter is not a dollar quote
    expect(kinds('$abc d')).toEqual(['error:$', 'identifier:abc', 'identifier:d'])
  })

  it('reads numbers', () => {
    expect(kinds('1 42 1_000_000 3.14 .5 5. 1e10 1.5E-3 2e+2 0x1F 0X_ff 0o17 0b1_01 1_0.0_1')).toEqual([
      'number:1',
      'number:42',
      'number:1_000_000',
      'number:3.14',
      'number:.5',
      'number:5.',
      'number:1e10',
      'number:1.5E-3',
      'number:2e+2',
      'number:0x1F',
      'number:0X_ff',
      'number:0o17',
      'number:0b1_01',
      'number:1_0.0_1',
    ])
    // a range: the integer, the operator, the integer
    expect(kinds('1..10')).toEqual(['number:1', 'operator:..', 'number:10'])
    // no exponent digits: the e starts a name (the server reports trailing junk)
    expect(kinds('1e')).toEqual(['number:1', 'identifier:e'])
    expect(kinds('0x')).toEqual(['number:0', 'identifier:x'])
    expect(kinds('a.b 1.')).toEqual(['identifier:a', 'punctuation:.', 'identifier:b', 'number:1.'])
  })

  it("reads operators by the server's rules", () => {
    expect(
      texts('a::int := b => c <> d != e <= f >= g || h -> i ->> j #> k #>> l @> m <@ n ? o ?| p ?& q @@ r'),
    ).toEqual(
      'a :: int := b => c <> d != e <= f >= g || h -> i ->> j #> k #>> l @> m <@ n ? o ?| p ?& q @@ r'.split(
        ' ',
      ),
    )
    // a multi-character operator cannot end in + or - …
    expect(texts('a+-b')).toEqual(['a', '+', '-', 'b'])
    expect(texts('a*-b')).toEqual(['a', '*', '-', 'b'])
    expect(texts('a<>-1')).toEqual(['a', '<>', '-', '1'])
    // … unless it contains one of ~ ! @ # % ^ & | ` ?
    expect(texts('a@-b')).toEqual(['a', '@-', 'b'])
    expect(texts('a !=- b')).toEqual(['a', '!=-', 'b'])
    // a comment start ends an operator
    expect(texts('a+/* c */b')).toEqual(['a', '+', '/* c */', 'b'])
    expect(texts('a<--c\nb')).toEqual(['a', '<', '--c', 'b'])
    expect(kinds('( ) [ ] , ; . :')).toEqual(
      ['(', ')', '[', ']', ',', ';', '.', ':'].map((c) => `punctuation:${c}`),
    )
    expect(kinds('+ - * / % ^ < > =')).toEqual(
      ['+', '-', '*', '/', '%', '^', '<', '>', '='].map((c) => `operator:${c}`),
    )
  })

  it('reads comments, nested block comments included', () => {
    expect(kinds('a -- to the end ; \nb')).toEqual([
      'identifier:a',
      'lineComment:-- to the end ; ',
      'identifier:b',
    ])
    expect(kinds('/* a /* b */ c ; */ d')).toEqual(['blockComment:/* a /* b */ c ; */', 'identifier:d'])
    expect(lex('/* a /* b */')[0]).toMatchObject({ kind: 'blockComment', unterminated: true })
    // quotes inside comments mean nothing
    expect(kinds('/* \' */ x -- "\ny')).toEqual([
      "blockComment:/* ' */",
      'identifier:x',
      'lineComment:-- "',
      'identifier:y',
    ])
  })

  it('reads psql commands', () => {
    expect(kinds("\\d+ shop.*\nselect 1 \\gset p_\n\\set x 'a \\\\ b' \\echo :x")).toEqual([
      'psqlCommand:\\d+ shop.*',
      'keyword:select',
      'number:1',
      'psqlCommand:\\gset p_',
      "psqlCommand:\\set x 'a \\\\ b'",
      'psqlCommand:\\echo :x',
    ])
    expect(kinds('select 1 \\; select 2 \\\\ select 3')).toEqual([
      'keyword:select',
      'number:1',
      'psqlCommand:\\;',
      'keyword:select',
      'number:2',
      'psqlCommand:\\\\',
      'keyword:select',
      'number:3',
    ])
    // the whole line belongs to these
    expect(kinds('\\! echo a \\ b\nx')).toEqual(['psqlCommand:\\! echo a \\ b', 'identifier:x'])
    expect(psqlCommandName('\\gset p_')).toBe('gset')
    expect(psqlCommandArguments('\\gset  p_ ')).toBe('p_')
    expect(psqlCommandName('\\;')).toBe(';')
    expect(psqlCommandName('\\restrict abc')).toBe('restrict')
    // without the psql layer a backslash is just a character the grammar rejects
    expect(kinds('\\d', { psql: false })).toEqual(['error:\\', 'identifier:d'])
  })

  it('reads psql variables, and leaves casts and assignments alone', () => {
    expect(kinds('select :a, :\'b\', :"c", :{?d}, e::int, f := 1, g[1:2]')).toEqual([
      'keyword:select',
      'psqlVariable::a',
      'punctuation:,',
      "psqlVariable::'b'",
      'punctuation:,',
      'psqlVariable::"c"',
      'punctuation:,',
      'psqlVariable::{?d}',
      'punctuation:,',
      'identifier:e',
      'operator:::',
      'keyword:int',
      'punctuation:,',
      'identifier:f',
      'operator::=',
      'number:1',
      'punctuation:,',
      'identifier:g',
      'punctuation:[',
      'number:1',
      'psqlVariable::2',
      'punctuation:]',
    ])
    expect(kinds('g[1:n] :x', { psql: false })).toEqual([
      'identifier:g',
      'punctuation:[',
      'number:1',
      'punctuation::',
      'identifier:n',
      'punctuation:]',
      'punctuation::',
      'identifier:x',
    ])
    expect(kinds(": 'a'")).toEqual(['punctuation::', "string:'a'"])
  })

  it('reads the data of COPY … FROM stdin as one token', () => {
    const sql = 'COPY t (a, b) FROM stdin WITH (FORMAT csv); -- data\n1,\'x;\n2,"y\n\\.\nselect 1;'
    expect(kinds(sql).slice(-5)).toEqual([
      'lineComment:-- data',
      'copyData:1,\'x;\n2,"y\n\\.',
      'keyword:select',
      'number:1',
      'punctuation:;',
    ])
    // COPY … TO, COPY from a file and COPY (query) have no data lines
    expect(kinds('copy t to stdout;\nx').at(-1)).toBe('identifier:x')
    expect(kinds("copy t from '/tmp/f';\nx").at(-1)).toBe('identifier:x')
    expect(kinds('copy (select a from stdin) to stdout;\nx').at(-1)).toBe('identifier:x')
    // the grammar takes STDOUT after FROM too
    expect(kinds('copy t from stdout;\n1\n\\.\nx').slice(-2)).toEqual(['copyData:1\n\\.', 'identifier:x'])
    // \copy … from stdin reads the following lines as well
    expect(kinds('\\copy t from stdin\n1\n\\.\nx').slice(-2)).toEqual(['copyData:1\n\\.', 'identifier:x'])
    expect(kinds('\\copy t from pstdin\nx').at(-1)).toBe('identifier:x')
    // CRLF files, an empty block, and a block the input ends in
    expect(kinds('copy t from stdin;\r\n1\r\n\\.\r\nx').slice(-2)).toEqual([
      'copyData:1\r\n\\.',
      'identifier:x',
    ])
    expect(kinds('copy t from stdin;\n\\.\nx').slice(-2)).toEqual(['copyData:\\.', 'identifier:x'])
    expect(lex('copy t from stdin;\n1\n2').at(-1)).toMatchObject({ kind: 'copyData', unterminated: true })
    // a line that only starts with \. is data
    expect(kinds('copy t from stdin;\n\\.x\n\\.\ny').slice(-2)).toEqual([
      'copyData:\\.x\n\\.',
      'identifier:y',
    ])
    // sent with \g, or as the member of a \; group: the data follows the line that sends it
    expect(kinds('copy t from stdin \\g\n1\n\\.\nx').slice(-2)).toEqual(['copyData:1\n\\.', 'identifier:x'])
    expect(kinds('copy t from stdin \\;\nselect 1;\n7\n\\.\nx').slice(-2)).toEqual([
      'copyData:7\n\\.',
      'identifier:x',
    ])
    expect(kinds('copy t from stdin;\n1\n\\.\nx', { psql: false }).at(-1)).toBe('identifier:x')
  })

  it('marks characters that start no token', () => {
    expect(kinds('a { b } \u0001')).toEqual([
      'identifier:a',
      'error:{',
      'identifier:b',
      'error:}',
      'error:\u0001',
    ])
  })

  it('handles an empty input and a very long one', () => {
    expect(lex('')).toEqual([])
    const long = `select ${Array.from({ length: 20000 }, (_, i) => `c${i}`).join(', ')} from t`
    expect(lex(long).filter((t) => t.kind === 'identifier').length).toBe(20001)
  })
})
