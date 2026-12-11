import { describe, expect, it } from 'vitest'
import { argumentDefaults } from '../src/server/object-facts.ts'
import { routineCallText } from '../src/server/object-statements.ts'

const add = [
  { name: 'a', mode: 'i', type: 'integer' },
  { name: 'b', mode: 'i', type: 'integer' },
  { name: 'r', mode: 'o', type: 'integer' },
]

describe('the call of a routine', () => {
  it('writes a function call with typed constants', () => {
    expect(routineCallText('my "s"', 'add', false, add, [{ value: '1' }, { value: null }])).toBe(
      'SELECT * FROM "my ""s"""."add"(\'1\'::integer, NULL::integer);',
    )
  })
  it('names the arguments after one left to its default', () => {
    expect(routineCallText('s', 'add', false, add, [{ default: true }, { value: "x'y" }])).toBe(
      'SELECT * FROM "s"."add"("b" => \'x\'\'y\'::integer);',
    )
  })
  it('tells the empty string from NULL and a default', () => {
    const greet = [
      { name: 'who', mode: 'i', type: 'text' },
      { name: 'n', mode: 'i', type: 'integer' },
      { name: 'sep', mode: 'i', type: 'text' },
    ]
    expect(
      routineCallText('s', 'greet', false, greet, [{ value: '' }, { value: null }, { default: true }]),
    ).toBe(`SELECT * FROM "s"."greet"(''::text, NULL::integer);`)
    // values not given are left to their defaults
    expect(routineCallText('s', 'greet', false, greet, [{ value: 'x' }])).toBe(
      `SELECT * FROM "s"."greet"('x'::text);`,
    )
  })
  it('writes a constant that is right whatever standard_conforming_strings is', () => {
    expect(
      routineCallText('s', 'f', false, [{ name: 'a', mode: 'i', type: 'text' }], [{ value: 'a\\b' }]),
    ).toBe(`SELECT * FROM "s"."f"(E'a\\\\b'::text);`)
    expect(
      routineCallText(
        's',
        'f',
        false,
        [{ name: 'a', mode: 'i', type: 'text' }],
        [{ value: "'; drop table x; --" }],
      ),
    ).toBe(`SELECT * FROM "s"."f"('''; drop table x; --'::text);`)
  })
  it('refuses a gap among arguments without names, and more values than arguments', () => {
    const f = [
      { name: '', mode: 'i', type: 'integer' },
      { name: '', mode: 'i', type: 'integer' },
    ]
    expect(() => routineCallText('s', 'f', false, f, [{ default: true }, { value: '2' }])).toThrow(
      /without a name/,
    )
    expect(routineCallText('s', 'f', false, f, [{ value: '2' }, { default: true }])).toBe(
      `SELECT * FROM "s"."f"('2'::integer);`,
    )
    expect(() =>
      routineCallText('s', 'f', false, f, [{ value: '1' }, { value: '2' }, { value: '3' }]),
    ).toThrow(/takes 2 values/)
  })
  it('calls a procedure', () => {
    expect(
      routineCallText(
        's',
        'archive',
        true,
        [{ name: 'd', mode: 'b', type: 'date' }],
        [{ value: '2026-01-01' }],
      ),
    ).toBe(`CALL "s"."archive"('2026-01-01'::date);`)
  })
  it('passes the rest of the arguments as one array', () => {
    const total = [
      { name: 'first', mode: 'i', type: 'integer' },
      { name: 'rest', mode: 'v', type: 'integer[]' },
    ]
    expect(routineCallText('s', 'total', false, total, [{ value: '1' }, { value: '{2,3}' }])).toBe(
      `SELECT * FROM "s"."total"('1'::integer, VARIADIC '{2,3}'::integer[]);`,
    )
  })
})

describe('the defaults of a routine', () => {
  it('are the last input arguments', () => {
    const args = [
      { name: 'a', mode: 'i', type: 'integer' },
      { name: 'b', mode: 'i', type: 'integer' },
      { name: 'r', mode: 'o', type: 'integer' },
    ]
    expect(argumentDefaults(args, 1).map((a) => a.hasDefault)).toEqual(['false', 'true', 'false'])
    expect(argumentDefaults(args, 0).map((a) => a.hasDefault)).toEqual(['false', 'false', 'false'])
  })
})
