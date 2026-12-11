import type { Filter } from '@bettermyadmin/engine-api'
import { quoteString } from '@bettermyadmin/sql-gen'
import { Lexer, TokenType, createServerContext } from '@bettermyadmin/sql-lexer'
import { describe, expect, it } from 'vitest'
import {
  MysqlEngineError,
  type MysqlFilterColumn,
  compileMysqlFilter,
  compileMysqlSort,
  operatorsOf,
  parseMysqlType,
} from '../src/language/index.ts'

const column = (name: string, type: string): [string, MysqlFilterColumn] => [
  name,
  { name, type: parseMysqlType(type) },
]
const COLUMNS = new Map([
  column('id', 'int'),
  column('name', 'varchar(190)'),
  column('body', 'longtext'),
  column('data', 'blob'),
  column('flags', "set('a','b')"),
  column('doc', 'json'),
  column('shape', 'geometry'),
  column('at', 'datetime'),
  column('we`ird "col', 'text'),
  column('*', 'int'),
])
const quote = (text: string) => quoteString(text)
const compile = (filter: Filter | null, allowRaw = false) =>
  compileMysqlFilter(filter, COLUMNS, { quote, allowRaw })
const refused = (filter: Filter, allowRaw = false) => {
  try {
    compile(filter, allowRaw)
  } catch (e) {
    expect(e).toBeInstanceOf(MysqlEngineError)
    return (e as Error).message
  }
  throw new Error(`compiled: ${JSON.stringify(filter)}`)
}

describe('compileMysqlFilter', () => {
  it('compiles each operator with names quoted and values as literals of the column type', () => {
    const cases: [Filter, string][] = [
      [{ field: ['id'], op: 'eq', value: '5' }, '`id` = 5'],
      [{ field: ['id'], op: 'ne', value: '5' }, '`id` <> 5'],
      [{ field: ['id'], op: 'in', values: ['1', '2'] }, '`id` IN (1, 2)'],
      [{ field: ['id'], op: 'notIn', values: ['1'] }, '`id` NOT IN (1)'],
      [{ field: ['id'], op: 'between', values: ['1', '9'] }, '`id` BETWEEN 1 AND 9'],
      [{ field: ['id'], op: 'notBetween', values: ['1', '9'] }, '`id` NOT BETWEEN 1 AND 9'],
      [{ field: ['id'], op: 'ge', value: '3' }, '`id` >= 3'],
      [{ field: ['id'], op: 'isNull' }, '`id` IS NULL'],
      [{ field: ['name'], op: 'isNotNull' }, '`name` IS NOT NULL'],
      [{ field: ['name'], op: 'eq', value: "it's" }, "`name` = 'it\\'s'"],
      [{ field: ['name'], op: 'like', value: 'a%' }, "`name` LIKE 'a%'"],
      [{ field: ['name'], op: 'notLike', value: 'a_' }, "`name` NOT LIKE 'a_'"],
      [{ field: ['name'], op: 'contains', value: '50%_|x' }, "`name` LIKE '%50|%|_||x%' ESCAPE '|'"],
      [{ field: ['name'], op: 'startsWith', value: 'a' }, "`name` LIKE 'a%' ESCAPE '|'"],
      [{ field: ['name'], op: 'endsWith', value: 'z' }, "`name` LIKE '%z' ESCAPE '|'"],
      [{ field: ['name'], op: 'regex', value: '^a' }, "`name` REGEXP '^a'"],
      [{ field: ['name'], op: 'notRegex', value: '^a' }, "`name` NOT REGEXP '^a'"],
      [{ field: ['flags'], op: 'hasMember', value: 'a' }, "FIND_IN_SET('a', `flags`) > 0"],
      [{ field: ['doc'], op: 'jsonContains', value: '{"a":1}' }, 'JSON_CONTAINS(`doc`, \'{\\"a\\":1}\')'],
      [{ field: ['data'], op: 'eq', value: { b64: 'AP8=', bytes: 2 } }, '`data` = 0x00ff'],
      [{ field: ['we`ird "col'], op: 'eq', value: 'x' }, "`we``ird \"col` = 'x'"],
      [{ field: ['*'], op: 'eq', value: '1' }, '`*` = 1'],
      [{ field: ['id'], op: 'eq', value: '1; DROP TABLE t' }, "`id` = '1; DROP TABLE t'"],
    ]
    for (const [filter, sql] of cases) expect(compile(filter), JSON.stringify(filter)).toBe(sql)
  })

  it('combines conditions; an empty conjunction is true and an empty disjunction false', () => {
    const a: Filter = { field: ['id'], op: 'eq', value: '1' }
    const b: Filter = { field: ['name'], op: 'isNull' }
    expect(compile({ and: [a, b] })).toBe('(`id` = 1 AND `name` IS NULL)')
    expect(compile({ or: [a, { not: b }] })).toBe('(`id` = 1 OR (NOT `name` IS NULL))')
    expect(compile({ and: [] })).toBe('TRUE')
    expect(compile({ or: [] })).toBe('FALSE')
    expect(compile(null)).toBeNull()
  })

  it('refuses what it cannot compile', () => {
    expect(refused({ field: ['nope'], op: 'eq', value: '1' })).toMatch(/no column "nope"/)
    expect(refused({ field: ['id', 'x'], op: 'eq', value: '1' })).toMatch(/no column/)
    expect(refused({ field: ['id'], op: 'sounds-like', value: '1' })).toMatch(/Unknown filter operator/)
    expect(refused({ field: ['id'], op: 'eq' })).toMatch(/needs a value/)
    expect(refused({ field: ['id'], op: 'eq', value: null })).toMatch(/needs a value/)
    expect(refused({ field: ['id'], op: 'in', values: [] })).toMatch(/list of values/)
    expect(refused({ field: ['id'], op: 'in', values: ['1', null] })).toMatch(/IS NULL/)
    expect(refused({ field: ['id'], op: 'between', values: ['1'] })).toMatch(/two values/)
    expect(refused({ field: ['name'], op: 'like', value: { b64: 'AA==', bytes: 1 } })).toMatch(/text value/)
    // an operator the column's type does not declare
    expect(refused({ field: ['shape'], op: 'eq', value: 'x' })).toMatch(/does not apply/)
    expect(refused({ field: ['id'], op: 'contains', value: '1' })).toMatch(/does not apply/)
    expect(refused({ field: ['at'], op: 'in', values: ['2024-01-01'] })).toMatch(/does not apply/)
    let deep: Filter = { field: ['id'], op: 'isNull' }
    for (let i = 0; i < 70; i++) deep = { not: deep }
    expect(refused(deep)).toMatch(/nested too deeply/)
  })

  it('takes a raw filter only when allowed, and only one whole expression', () => {
    const raw = (text: string, extra: object = {}): Filter => ({
      raw: { language: 'sql:mysql', text, ...extra },
    })
    expect(refused(raw('id > 1'))).toMatch(/not allowed/)
    expect(compile(raw('id > 1'), true)).toBe('(id > 1\n)')
    // a trailing comment ends at the line break, before the parenthesis closes
    expect(compile(raw('id > 1 -- note'), true)).toBe('(id > 1 -- note\n)')
    expect(compile(raw("name = ')' AND (id IN (1, 2))"), true)).toContain("name = ')'")
    expect(compile({ and: [raw('a = 1 OR b = 2'), { field: ['id'], op: 'eq', value: '3' }] }, true)).toBe(
      '((a = 1 OR b = 2\n) AND `id` = 3)',
    )
    for (const text of [
      'id > 1)',
      '(id > 1',
      '1) OR (1',
      "name = 'x",
      'id > 1; DROP TABLE t',
      'id /* open',
      '',
      '  ',
    ]) {
      expect(() => compile(raw(text), true), JSON.stringify(text)).toThrow(MysqlEngineError)
    }
    // where a backslash is text, a string ends at the quote after it: what follows is not in it
    const escaping = "name = '\\' ) OR (1=1 -- '"
    const ansi = { quote, allowRaw: true, noBackslashEscapes: true }
    expect(compile(raw(escaping), true)).toContain(escaping)
    expect(() => compileMysqlFilter(raw(escaping), COLUMNS, ansi)).toThrow(/parenthesis/)
    expect(compileMysqlFilter(raw("name = '\\'"), COLUMNS, ansi)).toBe("(name = '\\'\n)")
    expect(() => compile(raw("name = '\\'"), true)).toThrow(/unclosed/)
    expect(refused(raw('id > $1', { params: ['1'] }), true)).toMatch(/no parameters/)
    expect(refused({ raw: { language: 'sql:postgresql', text: 'id > 1' } }, true)).toMatch(/sql:mysql/)
  })

  it('declares for every kind of type only operators it compiles', () => {
    const types = ['int', 'decimal(5,2)', 'double', 'bit(4)', 'year', 'char(3)', 'text', 'binary(2)', 'blob']
    types.push(
      "enum('a')",
      "set('a')",
      'date',
      'time',
      'datetime',
      'json',
      'point',
      'uuid',
      'inet6',
      'vector(3)',
      'wat',
    )
    for (const type of types) {
      const desc = parseMysqlType(type)
      const columns = new Map([['c', { name: 'c', type: desc }]])
      for (const o of operatorsOf(desc)) {
        const filter: Filter =
          o.operands === 0
            ? { field: ['c'], op: o.op }
            : o.operands === 1
              ? { field: ['c'], op: o.op, value: '1' }
              : { field: ['c'], op: o.op, values: ['1', '2'] }
        expect(compileMysqlFilter(filter, columns, { quote }), `${type} ${o.op}`).toMatch(/`c`/)
      }
    }
  })
})

// A small deterministic generator: the same cases on every run, a different one on every index.
// NUL and Ctrl-Z are left to the tests against a server (test/db): the lexer reads `\\0` and `\\Z`
// by other rules than the server does.
function* texts(count: number): Generator<string> {
  const alphabet = [
    "'",
    '"',
    '\\',
    '`',
    '%',
    '_',
    '|',
    '\n',
    '\r',
    ';',
    '-',
    '/',
    '*',
    '#',
    ' ',
    'a',
    'Z',
    '0',
    'ü',
    '☃',
    '𝄞',
    '(',
    ')',
  ]
  let seed = 0x2545f491
  const next = () => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return (seed >>> 0) / 0x100000000
  }
  for (let i = 0; i < count; i++) {
    const length = Math.floor(next() * 12)
    let out = ''
    for (let j = 0; j < length; j++) out += alphabet[Math.floor(next() * alphabet.length)]
    yield out
  }
}

describe('compiled text round trips through the lexer', () => {
  const MODES = ['', 'NO_BACKSLASH_ESCAPES', 'ANSI_QUOTES', 'ANSI_QUOTES,NO_BACKSLASH_ESCAPES']

  /** The tokens of a condition that carry meaning. */
  const tokens = (sql: string, sqlMode: string) => {
    const lexer = new Lexer(sql, { context: createServerContext(80400, false, sqlMode) })
    expect(lexer.errors, sql).toEqual([])
    return lexer.list.tokens.filter((t) => t.type !== TokenType.Whitespace && t.type !== TokenType.Delimiter)
  }

  it('any text value is one string literal that reads back as the value, in every sql_mode', () => {
    for (const sqlMode of MODES) {
      const noBackslashEscapes = sqlMode.includes('NO_BACKSLASH_ESCAPES')
      const opts = { quote: (t: string) => quoteString(t, { noBackslashEscapes }) }
      // the lexer unescapes backslashes whatever the mode: where they are text, it reads the
      // statement with another character in their place, as the raw-filter check does
      const seen = (text: string) => (noBackslashEscapes ? text.replace(/\\/g, 'x') : text)
      for (const value of texts(400)) {
        const sql = compileMysqlFilter({ field: ['name'], op: 'eq', value }, COLUMNS, opts) as string
        const [name, equals, literal, ...rest] = tokens(seen(sql), sqlMode)
        const at = `${JSON.stringify(value)} in "${sqlMode}": ${sql}`
        expect(rest, at).toEqual([])
        expect(name?.type, at).toBe(TokenType.Symbol)
        expect(name?.value, at).toBe('name')
        expect(equals?.token, at).toBe('=')
        expect(literal?.type, at).toBe(TokenType.String)
        expect(literal?.value, at).toBe(seen(value))
      }
    }
  })

  it('any column name is one identifier that reads back as the name', () => {
    for (const sqlMode of MODES) {
      for (const name of texts(200)) {
        if (name === '') continue
        const columns = new Map([column(name, 'int')])
        const sql = compileMysqlFilter({ field: [name], op: 'isNull' }, columns, { quote }) as string
        const [symbol, is, nul, ...rest] = tokens(sql, sqlMode)
        const at = `${JSON.stringify(name)} in "${sqlMode}": ${sql}`
        expect(rest, at).toEqual([])
        expect(symbol?.type, at).toBe(TokenType.Symbol)
        expect(symbol?.value, at).toBe(name)
        expect(`${is?.token} ${nul?.token}`, at).toBe('IS NULL')
        expect(compileMysqlSort([{ field: [name], dir: 'desc' }], columns)).toEqual([`${symbol?.token} DESC`])
      }
    }
  })

  it('a pattern for literal text matches exactly the text, by the rules of LIKE with the named escape', () => {
    /** LIKE with ESCAPE '|', as the server reads the pattern. */
    const like = (pattern: string, subject: string): boolean => {
      let re = '^'
      for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i] as string
        if (c === '|' && i + 1 < pattern.length)
          re += (pattern[++i] as string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        else if (c === '%') re += '[\\s\\S]*'
        else if (c === '_') re += '[\\s\\S]'
        else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      }
      return new RegExp(`${re}$`, 'u').test(subject)
    }
    const all = [...texts(120)]
    for (const needle of all.slice(0, 40)) {
      const sql = compile({ field: ['name'], op: 'contains', value: needle }) as string
      const [, , literal, keyword, bar] = tokens(sql, '')
      expect(`${keyword?.token} ${bar?.value}`).toBe('ESCAPE |')
      const pattern = literal?.value as string
      for (const subject of all) {
        expect(like(pattern, subject), `${JSON.stringify(needle)} in ${JSON.stringify(subject)}`).toBe(
          subject.includes(needle),
        )
      }
    }
  })
})
