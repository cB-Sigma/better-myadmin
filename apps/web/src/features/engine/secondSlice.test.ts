import type { EngineStatementResult } from '@bettermyadmin/contracts'
import type { TypeInfo } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { HISTORY_MAX, HISTORY_MAX_CHARS, addToHistory, historyKey, parseHistory } from './history.ts'
import {
  callProblems,
  callValues,
  initialCallValue,
  readsObjectFacts,
  relationExtras,
  routineArguments,
  routineFacts,
  sequenceFacts,
  typeFacts,
} from './objectFacts.ts'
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

describe('what the server says of an object', () => {
  const args = {
    list: [
      { map: { name: 'who', mode: 'i', type: 'text', hasDefault: 'false' } },
      { map: { name: 'n', mode: 'i', type: 'integer', hasDefault: 'false' } },
      { map: { name: 'sep', mode: 'i', type: 'text', hasDefault: 'true' } },
      { map: { name: 'r', mode: 'zz', type: 'integer' } },
      { map: { name: 'x' } },
      'nonsense',
    ],
  } as never
  it('reads a routine and its arguments', () => {
    expect(routineArguments(null)).toEqual([])
    expect(routineArguments(args)).toEqual([
      { name: 'who', mode: 'i', type: 'text' },
      { name: 'n', mode: 'i', type: 'integer' },
      { name: 'sep', mode: 'i', type: 'text', hasDefault: true },
      { name: 'r', mode: 'i', type: 'integer' },
    ])
    const f = routineFacts({
      name: 'archive',
      routineKind: 'procedure',
      returns: 'void',
      strict: 'true',
      volatility: 'stable',
      parallel: 'nonsense',
      definition: null,
    })
    expect(f).toMatchObject({
      kind: 'procedure',
      returns: null,
      strict: true,
      // a fact the engine does not give is not there, instead of being its weakest value
      securityDefiner: null,
      volatility: 'stable',
      parallel: 'unsafe',
      definition: null,
    })
    expect(routineFacts({ name: 'p', routineKind: 'procedure', securityDefiner: 'false' })).toMatchObject({
      securityDefiner: false,
      strict: null,
      volatility: null,
      parallel: null,
    })
  })
  it('tells the empty string from nothing typed, NULL and a default', () => {
    const greet = { args: routineArguments(args).slice(0, 3) }
    const untouched = greet.args.map(initialCallValue)
    expect(untouched.map((v) => v.mode)).toEqual(['value', 'value', 'default'])
    // nothing typed is not a constant: it is neither '' nor NULL, and the form says so
    expect(callProblems(greet, untouched)).toEqual(['missing', 'missing', null])
    const empty = { mode: 'empty' as const, text: 'ignored' }
    const nul = { mode: 'null' as const, text: '' }
    const left = { mode: 'default' as const, text: '' }
    expect(callProblems(greet, [empty, nul, left])).toEqual([null, null, null])
    expect(
      callValues([empty, nul, left, { mode: 'value', text: "x'y" }, { mode: 'value', text: '' }]),
    ).toEqual([{ value: '' }, { value: null }, { default: true }, { value: "x'y" }, { default: true }])
    // an argument without a default cannot be left out
    expect(callProblems(greet, [empty, left, left])).toEqual([null, 'no-default', null])
  })
  it('refuses a gap among arguments without names', () => {
    const f = {
      args: [
        { name: '', mode: 'i' as const, type: 'integer', hasDefault: true },
        { name: '', mode: 'i' as const, type: 'integer', hasDefault: true },
      ],
    }
    const left = { mode: 'default' as const, text: '' }
    const two = { mode: 'value' as const, text: '2' }
    expect(callProblems(f, [left, two])).toEqual(['gap', null])
    expect(callProblems(f, [two, left])).toEqual([null, null])
    expect(callProblems(f, [left, left])).toEqual([null, null])
  })
  it('reads a sequence', () => {
    expect(
      sequenceFacts({ dataType: 'bigint', cycle: 'false', lastValue: null, ownedBy: '', comment: null }),
    ).toMatchObject({ dataType: 'bigint', cycle: false, lastValue: null, ownedBy: null })
    expect(sequenceFacts({ lastValue: '7', ownedBy: 'public.t.id', cycle: 'true' })).toMatchObject({
      lastValue: '7',
      ownedBy: 'public.t.id',
      cycle: true,
    })
  })
  it('reads a type by what it is', () => {
    expect(typeFacts({ typeKind: 'enum', labels: { list: ['a', 'b'] } } as never)).toMatchObject({
      kind: 'enum',
      labels: ['a', 'b'],
      domain: null,
      range: null,
    })
    expect(
      typeFacts({
        typeKind: 'domain',
        base: 'integer',
        notNull: 'true',
        default: '0',
        constraints: { list: [{ map: { name: 'pos', definition: 'CHECK (VALUE > 0)' } }] },
      } as never).domain,
    ).toEqual({
      base: 'integer',
      notNull: true,
      default: '0',
      constraints: [{ name: 'pos', definition: 'CHECK (VALUE > 0)' }],
    })
    expect(typeFacts({ typeKind: 'range', subtype: 'numeric', multirange: 'm' }).range).toEqual({
      subtype: 'numeric',
      multirange: 'm',
      collation: null,
      opclass: null,
    })
  })
  it('takes triggers, partitions and inheritance from the description', () => {
    const ref = (name: string) => ({
      server: 1,
      path: [
        { kind: 'database', name: 'd' },
        { kind: 'schema', name: 's' },
        { kind: 'table', name },
      ],
    })
    expect(relationExtras({})).toEqual({ triggers: [], partitions: [], parents: [], children: [] })
    expect(
      relationExtras({
        triggers: [{ name: 'tg', enabled: false, routine: 'log()', definition: null } as never],
        partitioning: {
          strategy: 'range',
          key: 'd',
          parent: null,
          bound: null,
          children: [{ ref: ref('p1'), bound: 'FOR VALUES FROM (1) TO (2)' }],
        },
        inheritance: { parents: [ref('base')], children: [] },
      }),
    ).toEqual({
      triggers: [{ name: 'tg', definition: '', enabled: false, function: 'log()' }],
      partitions: [{ schema: 's', name: 'p1', bound: 'FOR VALUES FROM (1) TO (2)' }],
      parents: [{ schema: 's', name: 'base' }],
      children: [],
    })
  })
  it('knows which servers read objects', () => {
    expect(readsObjectFacts(undefined)).toBe(false)
    expect(readsObjectFacts({ neutral: { ports: ['ddl'] } } as never)).toBe(true)
    expect(readsObjectFacts({ neutral: { ports: [] } } as never)).toBe(false)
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
