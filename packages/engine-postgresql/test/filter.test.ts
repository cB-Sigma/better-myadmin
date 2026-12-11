import type { Filter } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { type FilterColumn, PgParams, compileFilter, compileSort, paramText } from '../src/server/filter.ts'
import { decodeId, keyId, rowId } from '../src/server/identity.ts'

const col = (name: string, type: string, extra: Partial<FilterColumn> = {}): FilterColumn => ({
  name,
  cast: `"pg_catalog"."${type}"`,
  equality: true,
  ordering: true,
  textual: false,
  elementCast: null,
  bytea: false,
  ...extra,
})
const columns = new Map(
  [
    col('id', 'int4'),
    col('name', 'text', { textual: true }),
    col('we"ird', 'text', { textual: true }),
    col('doc', 'json', { equality: false, ordering: false }),
    col('tags', '_text', { elementCast: '"pg_catalog"."text"' }),
    col('pic', 'bytea', { bytea: true }),
  ].map((c) => [c.name, c]),
)
const compile = (filter: Filter | null, allowRaw = false) => {
  const params = new PgParams()
  return { sql: compileFilter(filter, columns, params, { allowRaw }), params: params.values }
}
const raw = (text: string, params?: string[]) => ({
  raw: { language: 'sql:postgresql', text, ...(params ? { params } : {}) },
})

describe('compileFilter', () => {
  it('returns null for no filter', () => {
    expect(compile(null)).toEqual({ sql: null, params: [] })
  })

  it('casts every value to the column type and passes it as a parameter', () => {
    expect(compile({ field: ['id'], op: 'eq', value: '5' })).toEqual({
      sql: '_r."id" = $1::"pg_catalog"."int4"',
      params: ['5'],
    })
    expect(compile({ field: ['id'], op: 'ne', value: '1; DROP TABLE x' })).toEqual({
      sql: '_r."id" <> $1::"pg_catalog"."int4"',
      params: ['1; DROP TABLE x'],
    })
    expect(compile({ field: ['id'], op: 'between', values: ['1', '9'] })).toEqual({
      sql: '_r."id" BETWEEN $1::"pg_catalog"."int4" AND $2::"pg_catalog"."int4"',
      params: ['1', '9'],
    })
    expect(compile({ field: ['id'], op: 'in', values: ['1', '2', '3'] })).toEqual({
      sql: '_r."id" IN ($1::"pg_catalog"."int4", $2::"pg_catalog"."int4", $3::"pg_catalog"."int4")',
      params: ['1', '2', '3'],
    })
    expect(compile({ field: ['id'], op: 'ge', value: '2' }).sql).toBe('_r."id" >= $1::"pg_catalog"."int4"')
  })

  it('quotes column names', () => {
    expect(compile({ field: ['we"ird'], op: 'isNull' }).sql).toBe('_r."we""ird" IS NULL')
  })

  it('compares as text where the type has no operator', () => {
    expect(compile({ field: ['doc'], op: 'eq', value: '{}' })).toEqual({
      sql: '_r."doc"::pg_catalog.text = $1::pg_catalog.text',
      params: ['{}'],
    })
    expect(compile({ field: ['doc'], op: 'notIn', values: ['1', '2'] }).sql).toBe(
      '_r."doc"::pg_catalog.text NOT IN ($1::pg_catalog.text, $2::pg_catalog.text)',
    )
    expect(() => compile({ field: ['doc'], op: 'lt', value: '1' })).toThrow(/without an ordering/)
  })

  it('matches patterns on text directly and on other types through their text', () => {
    expect(compile({ field: ['name'], op: 'like', value: 'a%' })).toEqual({
      sql: '_r."name" LIKE $1',
      params: ['a%'],
    })
    expect(compile({ field: ['id'], op: 'notIlike', value: '1%' }).sql).toBe(
      '_r."id"::pg_catalog.text NOT ILIKE $1',
    )
    expect(compile({ field: ['name'], op: 'contains', value: '50%_\\' })).toEqual({
      sql: '_r."name" ILIKE $1',
      params: ['%50\\%\\_\\\\%'],
    })
    expect(compile({ field: ['name'], op: 'startsWith', value: 'a' }).params).toEqual(['a%'])
    expect(compile({ field: ['name'], op: 'endsWith', value: 'a' }).params).toEqual(['%a'])
    expect(compile({ field: ['name'], op: 'regex', value: '^a' }).sql).toBe('_r."name" ~ $1')
    expect(compile({ field: ['name'], op: 'iregex', value: '^a' }).sql).toBe('_r."name" ~* $1')
  })

  it('compiles array and JSON operators', () => {
    expect(compile({ field: ['tags'], op: 'arrayContains', value: '{a}' }).sql).toBe(
      '_r."tags" @> $1::"pg_catalog"."_text"',
    )
    expect(compile({ field: ['tags'], op: 'arrayOverlaps', value: '{a}' }).sql).toBe(
      '_r."tags" && $1::"pg_catalog"."_text"',
    )
    expect(compile({ field: ['tags'], op: 'anyEq', value: 'a' }).sql).toBe(
      '$1::"pg_catalog"."text" = ANY (_r."tags")',
    )
    expect(compile({ field: ['doc'], op: 'jsonContains', value: '{}' }).sql).toBe(
      '_r."doc"::pg_catalog.jsonb @> $1::pg_catalog.jsonb',
    )
    expect(compile({ field: ['doc'], op: 'hasKey', value: 'k' }).sql).toBe(
      '_r."doc"::pg_catalog.jsonb ? $1::pg_catalog.text',
    )
    expect(() => compile({ field: ['id'], op: 'arrayContains', value: '{1}' })).toThrow(/array columns/)
  })

  it('nests and, or and not, numbering parameters in order', () => {
    const out = compile({
      and: [
        {
          or: [
            { field: ['id'], op: 'eq', value: '1' },
            { field: ['name'], op: 'isNotNull' },
          ],
        },
        { not: { field: ['name'], op: 'eq', value: 'x' } },
        { field: ['id'], op: 'isTrue' },
      ],
    })
    expect(out.sql).toBe(
      '((_r."id" = $1::"pg_catalog"."int4" OR _r."name" IS NOT NULL) AND (NOT _r."name" = $2::"pg_catalog"."text") AND _r."id" IS TRUE)',
    )
    expect(out.params).toEqual(['1', 'x'])
    expect(compile({ and: [] }).sql).toBe('TRUE')
    expect(compile({ or: [] }).sql).toBe('FALSE')
  })

  it('takes binary values: hex for bytea, text otherwise', () => {
    const cell = { b64: Buffer.from('hé').toString('base64'), bytes: 3 }
    expect(compile({ field: ['pic'], op: 'eq', value: cell }).params).toEqual(['\\x68c3a9'])
    expect(compile({ field: ['name'], op: 'eq', value: cell }).params).toEqual(['hé'])
    expect(paramText(null, columns.get('pic') as FilterColumn)).toBeNull()
    expect(() => paramText({ list: [] }, columns.get('name') as FilterColumn)).toThrow(/must be text/)
    expect(() => paramText({ t: 'x', v: 'y' }, columns.get('name') as FilterColumn)).toThrow(/must be text/)
  })

  it('embeds raw text only when allowed, in parentheses that a comment cannot swallow', () => {
    expect(() => compile(raw('1 = 1'))).toThrow(/not allowed/)
    expect(compile(raw('id > 3 -- note'), true)).toEqual({ sql: '(id > 3 -- note\n)', params: [] })
    expect(() => compile(raw('  '), true)).toThrow(/empty/)
    expect(() => compile({ raw: { language: 'mongo', text: '{}' } }, true)).toThrow(/sql:postgresql/)
  })

  it("renumbers a raw filter's parameters into the statement's", () => {
    expect(
      compile(
        {
          and: [
            { field: ['id'], op: 'gt', value: '5' },
            raw("label = $2 OR label = $1 OR note = $2 OR x = '$1' /* $2 */ OR y = $q$ $1 $q$", ['a', 'b']),
            { field: ['id'], op: 'lt', value: '9' },
          ],
        },
        true,
      ),
    ).toEqual({
      sql:
        '(_r."id" > $1::"pg_catalog"."int4" AND ' +
        "(label = $2 OR label = $3 OR note = $2 OR x = '$1' /* $2 */ OR y = $q$ $1 $q$\n) AND " +
        '_r."id" < $4::"pg_catalog"."int4")',
      params: ['5', 'b', 'a', '9'],
    })
    // a parameter nothing uses is not sent: the server could not tell its type
    expect(compile(raw('id > $2', ['x', '3']), true)).toEqual({ sql: '(id > $1\n)', params: ['3'] })
    expect(() => compile(raw('id = $1'), true)).toThrow(/uses \$1, and has 0 parameter/)
    expect(() => compile(raw('id = $3', ['1', '2']), true)).toThrow(/uses \$3/)
    expect(() => compile(raw('id = $0', ['1']), true)).toThrow(/uses \$0/)
  })

  it('refuses a raw filter that does not close what it opens', () => {
    expect(() => compile(raw("label = 'abc"), true)).toThrow(/unclosed/)
    expect(() => compile(raw('id > 3 /* note'), true)).toThrow(/unclosed/)
    expect(() => compile(raw('"id > 3'), true)).toThrow(/unclosed/)
    expect(compile(raw("label = 'a''b'"), true).sql).toBe("(label = 'a''b'\n)")
  })

  it('reads a backslash in a raw filter as the session does', () => {
    const text = "label = 'a\\' OR id = $1 --'"
    const on = new PgParams()
    expect(compileFilter(raw(text, ['1']), columns, on, { allowRaw: true })).toBe(
      "(label = 'a\\' OR id = $1 --'\n)",
    )
    expect(on.values).toEqual(['1'])
    // off: the backslash escapes the quote and the string runs on to the last one, $1 inside it
    const off = new PgParams()
    expect(
      compileFilter(raw(text, ['1']), columns, off, { allowRaw: true, standardConformingStrings: false }),
    ).toBe("(label = 'a\\' OR id = $1 --'\n)")
    expect(off.values).toEqual([])
  })

  it('writes bare columns for a condition that is read, not run under the alias', () => {
    expect(
      compileFilter({ field: ['id'], op: 'eq', value: '5' }, columns, new PgParams(), { bare: true }),
    ).toBe('"id" = $1::"pg_catalog"."int4"')
  })

  it('refuses unknown columns, operators and operand shapes', () => {
    expect(() => compile({ field: ['nope'], op: 'eq', value: '1' })).toThrow(/no column "nope"/)
    expect(() => compile({ field: ['id', 'sub'], op: 'eq', value: '1' })).toThrow(/no column "id.sub"/)
    expect(() => compile({ field: ['id'], op: 'DROP', value: '1' })).toThrow(/Unknown filter operator/)
    expect(() => compile({ field: ['id'], op: 'eq' })).toThrow(/needs a value/)
    expect(() => compile({ field: ['id'], op: 'in' })).toThrow(/needs a list/)
    expect(() => compile({ field: ['id'], op: 'between', values: ['1', '2', '3'] })).toThrow(/two values/)
    let deep: Filter = { field: ['id'], op: 'isNull' }
    for (let i = 0; i < 70; i++) deep = { not: deep }
    expect(() => compile(deep)).toThrow(/too deeply/)
  })
})

describe('compileSort', () => {
  it('orders by quoted columns, by text where the type has no ordering', () => {
    expect(
      compileSort(
        [
          { field: ['we"ird'], dir: 'desc' },
          { field: ['doc'], dir: 'asc' },
        ],
        columns,
      ),
    ).toEqual(['_r."we""ird" DESC', '_r."doc"::pg_catalog.text ASC'])
    expect(() => compileSort([{ field: ['nope'], dir: 'asc' }], columns)).toThrow(/no column/)
    expect(() => compileSort([{ field: ['id'], dir: 'sideways' as 'asc' }], columns)).toThrow(/asc or desc/)
  })
})

describe('record identity', () => {
  it('round-trips key values, whatever they contain', () => {
    for (const values of [['1'], ['eu', '42'], ['', ' '], ['a"b', "it's", '\\x00', 'ünï\n', '["k"]']]) {
      const id = keyId(values)
      expect(id).toMatch(/^[A-Za-z0-9_-]+$/)
      expect(decodeId(id)).toEqual({ kind: 'key', values })
    }
  })

  it('round-trips the address of a keyless row', () => {
    const id = rowId('16384', '(0,7)', '0123456789abcdef0123456789abcdef')
    expect(decodeId(id)).toEqual({
      kind: 'row',
      tableoid: '16384',
      ctid: '(0,7)',
      digest: '0123456789abcdef0123456789abcdef',
    })
  })

  it('refuses anything else', () => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
    for (const bad of [
      '',
      'not base64!',
      b64({ k: 1 }),
      b64([]),
      b64(['k']),
      b64(['x', '1']),
      b64(['k', 1]),
      b64(['r', '1', '(0,1)']),
      b64(['r', '1; DROP', '(0,1)', 'a'.repeat(32)]),
      b64(['r', '1', '(0,1) OR true', 'a'.repeat(32)]),
      b64(['r', '1', '(0,1)', 'zz']),
      Buffer.from('{{{').toString('base64url'),
    ]) {
      expect(() => decodeId(bad), bad).toThrow(/not valid/)
    }
  })
})
