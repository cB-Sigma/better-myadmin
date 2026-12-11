import { describe, expect, it } from 'vitest'
import {
  InsertWriter,
  copyEscape,
  copyField,
  copyInSql,
  copyLine,
  copyOutSql,
  literal,
  literalFamily,
  tableData,
} from '../src/data.ts'
import { column, table } from './support.ts'

const identity = {
  generation: 'a' as const,
  unlogged: false,
  sequenceSchema: 'public',
  sequenceName: 't_id_seq',
  type: 'integer',
  start: '1',
  increment: '1',
  min: '1',
  max: '2147483647',
  cache: '1',
  cycle: false,
}

describe('COPY text format', () => {
  it('reads a field back as its value', () => {
    expect(copyField('\\N')).toBeNull()
    expect(copyField('plain')).toBe('plain')
    expect(copyField('')).toBe('')
    expect(copyField('a\\tb\\nc\\\\d\\re\\bf\\fg\\vh')).toBe('a\tb\nc\\d\re\bf\fg\vh')
    // the text "\N" is written with its backslash doubled
    expect(copyField('\\\\N')).toBe('\\N')
    expect(copyField('\\101\\x41\\q')).toBe('AAq')
  })

  it('splits a line into values', () => {
    expect(copyLine('1\t\\N\t\ta\\tb')).toEqual(['1', null, '', 'a\tb'])
    expect(copyLine('')).toEqual([''])
  })

  it('writes what it reads', () => {
    for (const value of [null, '', '\\N', '\\.', 'a\tb\nc\rd\\e\b\f\v', 'ünï 😀'])
      expect(copyField(copyEscape(value))).toBe(value)
    expect(copyEscape('a\tb')).toBe('a\\tb')
  })
})

describe('constants for INSERT', () => {
  it('knows which types are written bare', () => {
    expect(literalFamily('integer')).toBe('integer')
    expect(literalFamily('bigint')).toBe('integer')
    expect(literalFamily('numeric(10,2)')).toBe('decimal')
    expect(literalFamily('double precision')).toBe('float')
    expect(literalFamily('boolean')).toBe('boolean')
    expect(literalFamily('integer[]')).toBe('other')
    expect(literalFamily('app.small')).toBe('other')
  })

  it('writes numbers bare only when that is the same value', () => {
    expect(literal(null, 'integer')).toBe('NULL')
    expect(literal('-9223372036854775808', 'integer')).toBe('-9223372036854775808')
    expect(literal('1.50', 'decimal')).toBe('1.50')
    expect(literal('NaN', 'decimal')).toBe("'NaN'")
    expect(literal('1e-100', 'decimal')).toBe("'1e-100'")
    expect(literal('0.1', 'float')).toBe('0.1')
    // bare, -0 is the integer zero with a minus sign: the float's sign would be lost
    expect(literal('-0', 'float')).toBe("'-0'")
    expect(literal('1e+308', 'float')).toBe("'1e+308'")
    expect(literal('Infinity', 'float')).toBe("'Infinity'")
    expect(literal('t', 'boolean')).toBe('true')
    expect(literal('f', 'boolean')).toBe('false')
    expect(literal("it's \\ here", 'other')).toBe("'it''s \\ here'")
    expect(literal('', 'other')).toBe("''")
  })
})

describe('statements for a table', () => {
  const t = table('t', [
    column('id', 'integer', { identity }),
    column('select', 'text'),
    column('len', 'integer', { generated: 's', defaultExpr: 'length("select")' }),
    column('n', 'numeric'),
  ])
  const d = tableData(t)

  it('leaves generated columns out and names the rest', () => {
    expect(d.columns.map((c) => c.name)).toEqual(['id', 'select', 'n'])
    expect(d.overriding).toBe(true)
    expect(copyInSql(d)).toBe('COPY public.t (id, "select", n) FROM stdin;')
    expect(copyOutSql(d)).toBe('COPY public.t (id, "select", n) TO STDOUT')
    expect(copyOutSql(tableData(t, 'id > 5'))).toBe(
      'COPY (SELECT id, "select", n FROM ONLY public.t WHERE id > 5) TO STDOUT',
    )
  })

  it('handles a table without columns to write', () => {
    const empty = tableData(table('bare', []))
    expect(copyInSql(empty)).toBe('COPY public.bare FROM stdin;')
    expect(copyOutSql(empty)).toBe('COPY (SELECT  FROM ONLY public.bare) TO STDOUT')
    expect(new InsertWriter(empty).row([''])).toBe('INSERT INTO public.bare DEFAULT VALUES;\n')
  })

  it('writes one INSERT per row, with DEFAULT in the place of a generated column', () => {
    const w = new InsertWriter(d)
    expect(w.row(['1', "it's", '2.5'])).toBe(
      "INSERT INTO public.t OVERRIDING SYSTEM VALUE VALUES (1, 'it''s', DEFAULT, 2.5);\n",
    )
    expect(w.row(['2', null, 'NaN'])).toBe(
      "INSERT INTO public.t OVERRIDING SYSTEM VALUE VALUES (2, NULL, DEFAULT, 'NaN');\n",
    )
    expect(w.flush()).toBe('')
  })

  it('writes several rows per INSERT, with column names and ON CONFLICT DO NOTHING', () => {
    const w = new InsertWriter(d, { rowsPerInsert: 2, columnNames: true, onConflictDoNothing: true })
    expect(w.row(['1', 'a', '1'])).toBe('')
    expect(w.row(['2', 'b', '2'])).toBe(
      "INSERT INTO public.t (id, \"select\", n) OVERRIDING SYSTEM VALUE VALUES\n\t(1, 'a', 1),\n\t(2, 'b', 2) ON CONFLICT DO NOTHING;\n",
    )
    expect(w.row(['3', 'c', '3'])).toBe('')
    expect(w.flush()).toBe(
      'INSERT INTO public.t (id, "select", n) OVERRIDING SYSTEM VALUE VALUES\n\t(3, \'c\', 3) ON CONFLICT DO NOTHING;\n',
    )
  })
})
