import type { EngineStatementResult } from '@bettermyadmin/contracts'
import type { TypeInfo } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { HISTORY_MAX, HISTORY_MAX_CHARS, addToHistory, historyKey, parseHistory } from './history.ts'
import {
  callProblems,
  callStatement,
  catalogRows,
  countStatement,
  initialCallValue,
  parseRoutineArgs,
  pgName,
  pgText,
  refreshMatviewStatement,
  routineCatalogQuery,
  sequenceQuery,
  speaksPostgres,
} from './pgCatalog.ts'
import { cellExportText, resultCsv, resultJson, resultTsv } from './resultExport.ts'
import { canPage, mergeApplied, resultFileName, sortableColumns, viewOf } from './results.ts'
import { emptyEntry, entryOperator, exampleRows } from './searchForm.ts'
import { factLabel, nativeFacts, sizeText } from './structureFacts.ts'

const col = (name: string, field: string | null = name) => ({
  name,
  source: field === null ? null : { container: { server: 1, path: [] }, field },
})

describe('a result as a file', () => {
  const columns = [col('id'), col('note'), col('data')]
  const rows = [
    ['1', 'plain', null],
    ['2', 'has, comma and "quote"', { b64: 'AP8=', bytes: 2 }],
    ['3', '', { list: ['a', null] }],
    ['4', ' padded\nline', { t: 'numeric', v: '1.50' }],
  ] as never
  it('writes CSV where NULL and the empty string stay apart', () => {
    expect(resultCsv(columns, rows)).toBe(
      [
        'id,note,data',
        '1,plain,',
        '2,"has, comma and ""quote""",\\x00ff',
        '3,"","[""a"",null]"',
        '4," padded\nline",1.50',
        '',
      ].join('\r\n'),
    )
  })
  it('writes JSON with the server text of scalars and numbered duplicate names', () => {
    const out = JSON.parse(resultJson([col('id'), col('id'), col('x')], [['1', '2', null]] as never))
    expect(out).toEqual([{ id: '1', id_2: '2', x: null }])
    expect(JSON.parse(resultJson(columns, rows))[1].data).toBe('\\x00ff')
    expect(JSON.parse(resultJson(columns, rows))[2].data).toEqual(['a', null])
  })
  it('writes clipboard lines a spreadsheet takes as cells', () => {
    expect(
      resultTsv([col('a'), col('b')], [
        ['x\ty', null],
        ['l1\nl2', ''],
      ] as never),
    ).toBe('a\tb\nx\\ty\tNULL\nl1\\nl2\t')
    expect(resultTsv([col('a')], [['v']] as never, false)).toBe('v')
  })
  it('gives a cell as text', () => {
    expect(cellExportText(null)).toBeNull()
    expect(cellExportText({ b64: '!!', bytes: 0 } as never)).toBe('')
  })
  it('names the file safely', () => {
    expect(resultFileName('my table/"x"', 'csv', new Date('2026-01-02T03:04:05Z'))).toBe(
      'my_table_x-20260102-030405.csv',
    )
    expect(resultFileName('', 'json', new Date('2026-01-02T03:04:05Z'))).toBe('result-20260102-030405.json')
  })
})

describe('a result between requests', () => {
  const statement = (over: Partial<EngineStatementResult>): EngineStatementResult =>
    ({
      index: 0,
      text: 'select 1',
      paged: true,
      effect: 'read',
      error: null,
      columns: [],
      rows: [],
      hasMore: false,
      editable: null,
      ...over,
    }) as EngineStatementResult
  it('pages only what was limited by the request and reads', () => {
    expect(canPage(statement({}))).toBe(true)
    expect(canPage(statement({ paged: false }))).toBe(false)
    expect(canPage(statement({ effect: 'data' }))).toBe(false)
    expect(canPage(statement({ columns: null }))).toBe(false)
    expect(canPage(statement({ error: { message: 'x' } as never }))).toBe(false)
  })
  it('orders by a column only when its name is the only one', () => {
    expect([...sortableColumns([{ name: 'id' }, { name: 'n' }, { name: 'id' }, { name: '' }])]).toEqual(['n'])
  })
  it('keeps the record tokens next to the rows', () => {
    const v = viewOf(
      statement({ rows: [['1'], ['2']], editable: { container: { server: 1, path: [] }, ids: ['a', 'b'] } }),
    )
    expect(v.ids).toEqual(['a', 'b'])
    expect(viewOf(statement({ rows: [['1']] })).ids).toEqual([null])
  })

  const view = {
    rows: [
      ['1', 'Ann', 'x'],
      ['2', 'Bob', 'y'],
      ['3', 'Cy', 'z'],
    ],
    ids: ['a', 'b', 'c'],
    hasMore: true,
  }
  const columns = [col('id'), col('label', 'name'), col('calc', null)]
  it('puts stored records in place by the column source, and takes deleted ones out', () => {
    const merged = mergeApplied(
      view as never,
      columns,
      ['id', 'name', 'extra'],
      {
        results: [
          { affected: 1, id: 'b2', record: { id: 'b2', values: ['2', 'Robert', 'ignored'] } },
          { affected: 1, id: null },
        ],
      } as never,
      [
        { kind: 'update', id: 'b' },
        { kind: 'delete', id: 'c' },
      ],
    )
    expect(merged.rows).toEqual([
      ['1', 'Ann', 'x'],
      ['2', 'Robert', 'y'],
    ])
    expect(merged.ids).toEqual(['a', 'b2'])
    expect(merged.hasMore).toBe(true)
    // the page's rows were not changed in place
    expect(view.rows[1]).toEqual(['2', 'Bob', 'y'])
  })
  it('reads a record answered by field name and leaves a refused change alone', () => {
    const merged = mergeApplied(
      view as never,
      columns,
      [],
      {
        results: [
          { affected: 1, id: 'a', record: { id: 'a', values: { name: 'Anna' } } },
          { affected: 0, id: null, error: { message: 'no' } },
          { affected: 0, id: null },
        ],
      } as never,
      [
        { kind: 'update', id: 'a' },
        { kind: 'update', id: 'b' },
        { kind: 'delete', id: 'c' },
      ],
    )
    expect(merged.rows[0]).toEqual(['1', 'Anna', 'x'])
    expect(merged.rows[1]).toEqual(['2', 'Bob', 'y'])
    // a delete that removed nothing leaves its row
    expect(merged.rows).toHaveLength(3)
  })
})

describe('the query history', () => {
  it('is kept per server and database', () => {
    expect(historyKey(2, 'shop')).not.toBe(historyKey(2, null))
    expect(historyKey(2, 'shop')).not.toBe(historyKey(3, 'shop'))
  })
  it('reads only what it wrote', () => {
    expect(parseHistory(null)).toEqual([])
    expect(parseHistory('{')).toEqual([])
    expect(parseHistory('{"a":1}')).toEqual([])
    expect(parseHistory('[{"text":"select 1","at":5,"failed":false},{"text":7},null]')).toEqual([
      { text: 'select 1', at: 5, failed: false },
    ])
  })
  it('puts the newest first, once, and is bounded', () => {
    let list = addToHistory([], { text: ' select 1 ', at: 1, failed: false })
    list = addToHistory(list, { text: 'select 2', at: 2, failed: true })
    list = addToHistory(list, { text: 'select 1', at: 3, failed: false })
    expect(list).toEqual([
      { text: 'select 1', at: 3, failed: false },
      { text: 'select 2', at: 2, failed: true },
    ])
    expect(addToHistory(list, { text: '  ', at: 4, failed: false })).toEqual(list)
    expect(addToHistory(list, { text: 'x'.repeat(HISTORY_MAX_CHARS + 1), at: 4, failed: false })).toEqual(
      list,
    )
    for (let i = 0; i < HISTORY_MAX + 10; i++)
      list = addToHistory(list, { text: `q${i}`, at: i, failed: false })
    expect(list).toHaveLength(HISTORY_MAX)
    expect(list[0]?.text).toBe(`q${HISTORY_MAX + 9}`)
  })
})

describe('the statements written for PostgreSQL', () => {
  const ns = [
    { kind: 'database', name: 'd' },
    { kind: 'schema', name: 'my "s"' },
  ]
  const fn = { server: 1, path: [...ns, { kind: 'function', name: 'add(a integer, b integer)' }] }
  it('is only used for that language', () => {
    expect(speaksPostgres('sql:postgresql')).toBe(true)
    expect(speaksPostgres('sql:mysql')).toBe(false)
    expect(speaksPostgres(undefined)).toBe(false)
  })
  it('quotes constants whatever standard_conforming_strings is', () => {
    expect(pgText("it's")).toBe("'it''s'")
    expect(pgText('a\\b')).toBe("E'a\\\\b'")
    expect(pgText("'; drop table x; --")).toBe("'''; drop table x; --'")
    expect(pgName('a"b')).toBe('"a""b"')
  })
  it('names the object of a catalog query as constants, never as text of the statement', () => {
    const evil = { server: 1, path: [...ns, { kind: 'sequence', name: "s'; drop" }] }
    expect(sequenceQuery(evil)).toContain("s.sequencename = 's''; drop'")
    expect(sequenceQuery(evil)).toContain('s.schemaname = \'my "s"\'')
    expect(routineCatalogQuery(fn)).toContain("'add(a integer, b integer)'")
  })
  it('reads the arguments the catalog query answers', () => {
    expect(parseRoutineArgs(null)).toEqual([])
    expect(parseRoutineArgs('nonsense')).toEqual([])
    expect(
      parseRoutineArgs(
        '[{"name":"a","mode":"i","type":"integer"},{"name":"","mode":"zz","type":"text"},{"x":1}]',
      ),
    ).toEqual([
      { name: 'a', mode: 'i', type: 'integer' },
      { name: '', mode: 'i', type: 'text' },
    ])
  })
  const facts = {
    name: 'add',
    kind: 'function' as const,
    args: [
      { name: 'a', mode: 'i' as const, type: 'integer' },
      { name: 'b', mode: 'i' as const, type: 'integer' },
      { name: 'r', mode: 'o' as const, type: 'integer' },
    ],
  }
  it('writes a function call with typed constants', () => {
    expect(
      callStatement(fn, facts, [
        { mode: 'value', text: '1' },
        { mode: 'null', text: '' },
      ]),
    ).toBe('SELECT * FROM "my ""s"""."add"(\'1\'::integer, NULL::integer);')
  })
  it('names the arguments after one left to its default', () => {
    expect(
      callStatement(fn, facts, [
        { mode: 'default', text: '' },
        { mode: 'value', text: "x'y" },
      ]),
    ).toBe('SELECT * FROM "my ""s"""."add"("b" => \'x\'\'y\'::integer);')
  })
  it('tells the empty string from nothing typed, NULL and a default', () => {
    const greet = {
      name: 'greet',
      kind: 'function' as const,
      args: parseRoutineArgs(
        '[{"name":"who","mode":"i","type":"text"},{"name":"n","mode":"i","type":"integer"},{"name":"sep","mode":"i","type":"text"}]',
        1,
      ),
    }
    expect(greet.args.map((a) => a.hasDefault === true)).toEqual([false, false, true])
    expect(greet.args.map(initialCallValue).map((v) => v.mode)).toEqual(['value', 'value', 'default'])
    // nothing typed is not a constant: it is neither '' nor NULL, and the form says so
    const untouched = greet.args.map(initialCallValue)
    expect(callProblems(greet, untouched)).toEqual(['missing', 'missing', null])
    expect(callStatement(fn, greet, untouched)).not.toContain("''")
    const empty = { mode: 'empty' as const, text: 'ignored' }
    const nul = { mode: 'null' as const, text: '' }
    const left = { mode: 'default' as const, text: '' }
    expect(callProblems(greet, [empty, nul, left])).toEqual([null, null, null])
    expect(callStatement(fn, greet, [empty, nul, left])).toBe(
      `SELECT * FROM "my ""s"""."greet"(''::text, NULL::integer);`,
    )
    // an argument without a default cannot be left out
    expect(callProblems(greet, [empty, left, left])).toEqual([null, 'no-default', null])
  })
  it('refuses a gap among arguments without names', () => {
    const f = {
      name: 'f',
      kind: 'function' as const,
      args: parseRoutineArgs(
        '[{"name":"","mode":"i","type":"integer"},{"name":"","mode":"i","type":"integer"}]',
        2,
      ),
    }
    const left = { mode: 'default' as const, text: '' }
    const two = { mode: 'value' as const, text: '2' }
    expect(callProblems(f, [left, two])).toEqual(['gap', null])
    expect(callProblems(f, [two, left])).toEqual([null, null])
    expect(callProblems(f, [left, left])).toEqual([null, null])
  })
  it('does not count defaults on output arguments', () => {
    const args = parseRoutineArgs(
      '[{"name":"a","mode":"i","type":"integer"},{"name":"r","mode":"o","type":"integer"}]',
      1,
    )
    expect(args.map((a) => a.hasDefault === true)).toEqual([true, false])
  })
  it('calls a procedure', () => {
    expect(
      callStatement(
        fn,
        { name: 'archive', kind: 'procedure', args: [{ name: 'd', mode: 'b', type: 'date' }] },
        [{ mode: 'value', text: '2026-01-01' }],
      ),
    ).toBe('CALL "my ""s"""."archive"(\'2026-01-01\'::date);')
  })
  it('passes the rest of the arguments as one array', () => {
    const total = {
      name: 'total',
      kind: 'function' as const,
      args: [
        { name: 'first', mode: 'i' as const, type: 'integer' },
        { name: 'rest', mode: 'v' as const, type: 'integer[]' },
      ],
    }
    expect(
      callStatement(fn, total, [
        { mode: 'value', text: '1' },
        { mode: 'value', text: '{2,3}' },
      ]),
    ).toBe(`SELECT * FROM "my ""s"""."total"('1'::integer, VARIADIC '{2,3}'::integer[]);`)
  })
  it('counts and refreshes', () => {
    expect(countStatement('select * from t;\n')).toBe(
      'SELECT count(*) FROM (\nselect * from t\n) AS bma_count',
    )
    expect(refreshMatviewStatement({ server: 1, path: [...ns, { kind: 'matview', name: 'mv' }] })).toBe(
      'REFRESH MATERIALIZED VIEW "my ""s"""."mv";',
    )
  })
  it('reads the rows of an answer by column name and throws its error', () => {
    const s = {
      error: null,
      columns: [{ name: 'a' }, { name: 'b' }],
      rows: [
        ['1', null],
        ['2', ['x']],
      ],
    }
    expect(catalogRows(s as never)).toEqual([
      { a: '1', b: null },
      { a: '2', b: '["x"]' },
    ])
    expect(catalogRows(undefined)).toEqual([])
    expect(() => catalogRows({ error: { message: 'denied' }, columns: null, rows: [] } as never)).toThrow()
  })
})

describe('the table search form', () => {
  const OPS: TypeInfo['operators'] = [
    { op: 'eq', label: '=', operands: 1 },
    { op: 'between', label: 'BETWEEN', operands: 2 },
    { op: 'in', label: 'IN (…)', operands: 'list' },
    { op: 'isNull', label: 'IS NULL', operands: 0 },
  ]
  const ops = (field: string) => (field === 'blob' ? undefined : field === 'flag' ? [OPS[3]!, OPS[0]!] : OPS)
  it('uses the first operator until one is chosen', () => {
    expect(entryOperator(emptyEntry(), OPS)?.op).toBe('eq')
    expect(entryOperator({ op: 'in', values: [] }, OPS)?.op).toBe('in')
    expect(entryOperator(emptyEntry(), undefined)).toBeUndefined()
  })
  it('makes filter rows of the lines that say something', () => {
    const entries = new Map([
      ['id', { op: '', values: ['7', ''] }],
      ['name', emptyEntry()],
      ['total', { op: 'between', values: ['1', '9'] }],
      ['half', { op: 'between', values: ['1', ''] }],
      ['tags', { op: 'in', values: ['a, b'] }],
      ['note', { op: 'isNull', values: ['', ''] }],
      ['flag', emptyEntry()],
      ['blob', { op: 'eq', values: ['x'] }],
    ])
    expect(
      exampleRows(['id', 'name', 'total', 'half', 'tags', 'note', 'flag', 'blob'], entries, ops),
    ).toEqual([
      { field: 'id', op: 'eq', values: ['7'] },
      { field: 'total', op: 'between', values: ['1', '9'] },
      { field: 'tags', op: 'in', values: ['a, b'] },
      { field: 'note', op: 'isNull', values: [] },
    ])
  })
})

describe("an engine's own facts of a table", () => {
  it('reads the keys as words', () => {
    expect(factLabel('accessMethod')).toBe('Access method')
    expect(factLabel('totalBytes')).toBe('Total size')
    expect(factLabel('oid')).toBe('Oid')
  })
  it('formats sizes in binary steps', () => {
    expect(sizeText(0)).toBe('0 B')
    expect(sizeText(1023)).toBe('1023 B')
    expect(sizeText(8192)).toBe('8 kB')
    expect(sizeText(172032)).toBe('168 kB')
    expect(sizeText(1536 * 1024)).toBe('1.5 MB')
  })
  it('shows a value by what it is', () => {
    const ref = {
      server: 1,
      path: [
        { kind: 'database', name: 'd' },
        { kind: 'table', name: 't' },
      ],
    }
    expect(
      nativeFacts(
        {
          owner: 'me',
          tablespace: null,
          options: [],
          totalBytes: '8192',
          rowSecurity: false,
          partitionOf: ref,
          definition: ' SELECT 1\n FROM t;',
          privileges: { select: true, insert: false },
          skipped: 'x',
        },
        ['skipped'],
      ),
    ).toEqual([
      { key: 'owner', label: 'Owner', type: 'text', text: 'me' },
      { key: 'totalBytes', label: 'Total size', type: 'text', text: '8 kB' },
      { key: 'rowSecurity', label: 'Row security', type: 'bool', value: false },
      { key: 'partitionOf', label: 'Partition of', type: 'ref', ref },
      { key: 'definition', label: 'Definition', type: 'code', text: ' SELECT 1\n FROM t;' },
      { key: 'privileges', label: 'Privileges', type: 'text', text: 'select' },
    ])
  })
})
