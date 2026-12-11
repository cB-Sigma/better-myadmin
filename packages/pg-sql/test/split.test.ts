import { describe, expect, it } from 'vitest'
import { type LexOptions, type ScriptItem, split, splitScript } from '../src/index.ts'

/** The items in a form that is short to compare. */
function items(text: string, options?: LexOptions): unknown[] {
  return splitScript(text, options).map((item: ScriptItem) => {
    if (item.kind === 'sql') {
      return item.terminator === 'psql' ? ['sql', item.text, item.terminatorCommand] : ['sql', item.text]
    }
    if (item.kind === 'psql') return ['psql', item.name, item.args]
    return ['copyData', item.text, item.terminated]
  })
}

const texts = (text: string, options?: LexOptions) => split(text, options).map((s) => s.text)

describe('split', () => {
  it('splits on semicolons and keeps the trailing statement', () => {
    expect(texts('select 1; select 2')).toEqual(['select 1', 'select 2'])
    expect(split('select 1; select 2').map((s) => s.terminator)).toEqual([';', 'eof'])
  })

  it('drops empty statements and comments on their own', () => {
    expect(texts(';;  ; select 1;;')).toEqual(['select 1'])
    expect(texts('')).toEqual([])
    expect(texts('  \n\t')).toEqual([])
    expect(texts('-- only a comment\n')).toEqual([])
    expect(texts('/* a */ ; -- b\n;')).toEqual([])
  })

  it('reports where a statement is', () => {
    const [first, second] = split('select 1;\n  select 2')
    expect(first).toMatchObject({ start: 0, bodyStart: 0, end: 8, terminatorEnd: 9, line: 1, column: 1 })
    expect(second).toMatchObject({ start: 12, bodyStart: 12, end: 20, terminatorEnd: 20, line: 2, column: 3 })
  })

  it('keeps a leading comment with its statement and leaves a trailing one out', () => {
    const [statement] = split('-- lead\nselect 1; /* tail */')
    expect(statement).toMatchObject({
      text: '-- lead\nselect 1',
      start: 0,
      bodyStart: 8,
      end: 16,
      line: 2,
      column: 1,
    })
    expect(split('-- lead\nselect 1; /* tail */')).toHaveLength(1)
  })

  it('does not split inside strings, quoted identifiers, dollar quotes or comments', () => {
    expect(texts('select \';\' , ";" , $$;$$ , $a$;$a$; select 2')).toEqual([
      'select \';\' , ";" , $$;$$ , $a$;$a$',
      'select 2',
    ])
    expect(texts('select 1 /* ; /* ; */ ; */ , 2 -- ;\n; select 3')).toEqual([
      'select 1 /* ; /* ; */ ; */ , 2',
      'select 3',
    ])
    expect(texts("select E'a\\';' ; select U&'x;' , U&\"y;\"")).toEqual([
      "select E'a\\';'",
      'select U&\'x;\' , U&"y;"',
    ])
  })

  it('does not split inside parentheses', () => {
    expect(
      texts('create rule r as on insert to t do also (insert into a values (1); delete from b); select 1'),
    ).toEqual([
      'create rule r as on insert to t do also (insert into a values (1); delete from b)',
      'select 1',
    ])
  })

  it('reads a backslash in a plain string by standard_conforming_strings', () => {
    const text = "select 'a\\'; select 2;'"
    expect(texts(text, { standardConformingStrings: false })).toEqual([text])
    expect(texts(text)).toEqual(["select 'a\\'", 'select 2', "'"])
    expect(split(text)[2]).toMatchObject({ unterminated: true, terminator: 'eof' })
  })

  it('marks a statement that ends inside a string or comment', () => {
    expect(split("select 'open")[0]).toMatchObject({ text: "select 'open", unterminated: true })
    expect(split('select 1 /* open')[0]).toMatchObject({ text: 'select 1', unterminated: true })
    expect(split('select "open')[0]).toMatchObject({ unterminated: true })
    expect(split('select $x$ open $y$')[0]).toMatchObject({ unterminated: true })
    expect(split('select 1')[0]?.unterminated).toBeUndefined()
  })

  describe('BEGIN ATOMIC', () => {
    it('keeps the body of an SQL-standard function in one statement', () => {
      const body =
        'create function f() returns int language sql begin atomic select 1; select case when true then 1 else 2 end; end'
      expect(texts(`${body}; select 3;`)).toEqual([body, 'select 3'])
    })

    it('follows nested CASE … END', () => {
      const body = [
        'CREATE OR REPLACE PROCEDURE p(a int)',
        'BEGIN ATOMIC',
        '  INSERT INTO t VALUES (CASE WHEN a > 0 THEN CASE a WHEN 1 THEN 1 ELSE 2 END ELSE 0 END);',
        '  SELECT 1;',
        'END',
      ].join('\n')
      expect(texts(`${body};\nselect 1`)).toEqual([body, 'select 1'])
    })

    it('is not confused by BEGIN as a transaction command', () => {
      expect(texts('begin; select 1; end;')).toEqual(['begin', 'select 1', 'end'])
      expect(texts('begin atomic; select 1;')).toEqual(['begin atomic', 'select 1'])
      expect(texts('create table atomic (begin int); select 1;')).toEqual([
        'create table atomic (begin int)',
        'select 1',
      ])
    })

    it('leaves a dollar-quoted body alone', () => {
      const body = 'create function f() returns int as $$ begin return 1; end $$ language plpgsql'
      expect(texts(`${body}; select 2`)).toEqual([body, 'select 2'])
    })
  })

  describe('COPY data', () => {
    it('takes the lines after COPY … FROM stdin up to the end marker', () => {
      expect(items('copy t from stdin;\n1\ta\n2\tb;\n\\.\nselect 1;')).toEqual([
        ['sql', 'copy t from stdin'],
        ['copyData', '1\ta\n2\tb;\n', true],
        ['sql', 'select 1'],
      ])
    })

    it('reports where the data is', () => {
      const data = splitScript('copy t from stdin;\n1\n\\.\n')[1]
      expect(data).toMatchObject({ kind: 'copyData', start: 19, end: 23, line: 2, column: 1 })
    })

    it('takes the rest of the input when the end marker is missing', () => {
      expect(items('copy t from stdin;\n1\n')).toEqual([
        ['sql', 'copy t from stdin'],
        ['copyData', '1\n', false],
      ])
    })

    it('reads data that looks like SQL as data', () => {
      expect(
        items("COPY t (a) FROM STDIN WITH (FORMAT csv);\n'; drop table t; --\n$$\n\\.\nselect 1"),
      ).toEqual([
        ['sql', 'COPY t (a) FROM STDIN WITH (FORMAT csv)'],
        ['copyData', "'; drop table t; --\n$$\n", true],
        ['sql', 'select 1'],
      ])
    })

    it('has no data for COPY … TO or COPY … FROM a file', () => {
      expect(items('copy t to stdout; select 1;')).toEqual([
        ['sql', 'copy t to stdout'],
        ['sql', 'select 1'],
      ])
      expect(items('copy (select 1) to stdout;\nselect 2;')).toEqual([
        ['sql', 'copy (select 1) to stdout'],
        ['sql', 'select 2'],
      ])
      expect(items("copy t from '/tmp/x';\nselect 2;")).toEqual([
        ['sql', "copy t from '/tmp/x'"],
        ['sql', 'select 2'],
      ])
    })

    it('does not start the next statement at a comment before the data', () => {
      expect(items('copy t from stdin; -- note\n1\n\\.\nselect 1;')).toEqual([
        ['sql', 'copy t from stdin'],
        ['copyData', '1\n', true],
        ['sql', 'select 1'],
      ])
    })

    it('reads no data without psql syntax', () => {
      expect(texts('copy t from stdin;\nselect 1;', { psql: false })).toEqual([
        'copy t from stdin',
        'select 1',
      ])
    })
  })

  describe('psql commands', () => {
    it('returns a command on its own line as an item', () => {
      expect(items('\\c db\nselect 1;\n\\d+ t')).toEqual([
        ['psql', 'c', 'db'],
        ['sql', 'select 1'],
        ['psql', 'd+', 't'],
      ])
    })

    it('ends a statement at a command that sends the buffer', () => {
      expect(items('select 1 \\gset x_\nselect 2 \\g\nselect 3 \\gx')).toEqual([
        ['sql', 'select 1', '\\gset x_'],
        ['sql', 'select 2', '\\g'],
        ['sql', 'select 3', '\\gx'],
      ])
      expect(split('select 1 \\gset x_')[0]).toMatchObject({ terminator: 'psql', end: 8, terminatorEnd: 17 })
    })

    it('splits at the separator that sends statements together', () => {
      const text = ['select 1 ', '; select 2 ', '; select 3;'].join('\\')
      expect(items(text)).toEqual([
        ['sql', 'select 1', '\\;'],
        ['sql', 'select 2', '\\;'],
        ['sql', 'select 3'],
      ])
    })

    it('takes a command out of the statement it is written in', () => {
      expect(items('select\n\\echo hi\n1;')).toEqual([
        ['psql', 'echo', 'hi'],
        ['sql', 'select\n\n1'],
      ])
    })

    it('discards the buffer at a reset', () => {
      expect(items('select 1\n\\r\nselect 2;')).toEqual([
        ['psql', 'r', ''],
        ['sql', 'select 2'],
      ])
    })

    it('reads several commands on a line', () => {
      expect(items('\\set x 1 \\\\ select :x;')).toEqual([
        ['psql', 'set', 'x 1'],
        ['sql', 'select :x'],
      ])
    })

    it('keeps conditional commands as items and both branches as statements', () => {
      expect(items('\\if true\nselect 1;\n\\else\nselect 2;\n\\endif')).toEqual([
        ['psql', 'if', 'true'],
        ['sql', 'select 1'],
        ['psql', 'else', ''],
        ['sql', 'select 2'],
        ['psql', 'endif', ''],
      ])
    })

    it('keeps variables in the statement', () => {
      expect(texts('select :foo, :\'bar\', :"baz";')).toEqual(['select :foo, :\'bar\', :"baz"'])
    })

    it('does not start a statement at a comment before a command', () => {
      expect(items('-- note\n\\set x 1\nselect 1;')).toEqual([
        ['psql', 'set', 'x 1'],
        ['sql', 'select 1'],
      ])
    })

    it('reads a backslash as text without psql syntax', () => {
      expect(texts('select 1 \\g', { psql: false })).toEqual(['select 1 \\g'])
    })
  })

  it('reads the restrict lines pg_dump writes', () => {
    expect(items('\\restrict abc\nSET x = 1;\n\\unrestrict abc\n')).toEqual([
      ['psql', 'restrict', 'abc'],
      ['sql', 'SET x = 1'],
      ['psql', 'unrestrict', 'abc'],
    ])
  })

  it('handles CRLF line ends', () => {
    expect(items('select 1;\r\ncopy t from stdin;\r\n1\r\n\\.\r\nselect 2;\r\n')).toEqual([
      ['sql', 'select 1'],
      ['sql', 'copy t from stdin'],
      ['copyData', '1\r\n', true],
      ['sql', 'select 2'],
    ])
  })
})
