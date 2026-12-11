import { REPRESENTATIONS, TYPE_EDITORS } from '@bettermyadmin/engine-api'
import { quoteString } from '@bettermyadmin/sql-gen'
import { describe, expect, it } from 'vitest'
import {
  MYSQL_OPERATORS,
  MYSQL_UNARY_FUNCTIONS,
  MYSQL_VALUE_FUNCTIONS,
  mysqlLiteral,
  mysqlTypeGroups,
  mysqlTypeInfo,
  parseMysqlType,
} from '../src/language/index.ts'

const quote = (text: string) => quoteString(text)
const literal = (cell: Parameters<typeof mysqlLiteral>[0], type: string) =>
  mysqlLiteral(cell, parseMysqlType(type), quote)
const bytes = (...b: number[]) => ({ b64: Buffer.from(b).toString('base64'), bytes: b.length })

describe('parseMysqlType', () => {
  it('reads the name, the arguments and the attributes of a column type', () => {
    expect(parseMysqlType('int(10) unsigned zerofill')).toMatchObject({
      base: 'int',
      args: '10',
      unsigned: true,
      zerofill: true,
      kind: 'int',
      rep: 'integer',
    })
    expect(parseMysqlType('DECIMAL(10,2)')).toMatchObject({ base: 'decimal', args: '10,2', kind: 'decimal' })
    expect(parseMysqlType('varchar(190)')).toMatchObject({ base: 'varchar', kind: 'char', rep: 'text' })
    expect(parseMysqlType('datetime(6)')).toMatchObject({ base: 'datetime', args: '6', kind: 'datetime' })
    expect(parseMysqlType('double precision').base).toBe('double')
    expect(parseMysqlType('boolean')).toMatchObject({ base: 'tinyint', args: '1' })
    expect(parseMysqlType('serial')).toMatchObject({ base: 'bigint', unsigned: true })
  })

  it('unescapes the values of ENUM and SET', () => {
    expect(parseMysqlType("enum('a','it''s','c,d','')").values).toEqual(['a', "it's", 'c,d', ''])
    expect(parseMysqlType("set('x','y')")).toMatchObject({ kind: 'set', values: ['x', 'y'] })
  })

  it('gives every type a representation; a name it does not know is opaque', () => {
    const reps: Record<string, string> = {
      bigint: 'integer',
      float: 'float',
      double: 'float',
      'decimal(5,2)': 'decimal',
      'bit(8)': 'bytes',
      year: 'integer',
      date: 'date',
      'time(3)': 'time',
      timestamp: 'timestamp',
      longtext: 'text',
      'binary(4)': 'bytes',
      longblob: 'bytes',
      json: 'json',
      multipolygon: 'geometry',
      uuid: 'text',
      inet6: 'text',
    }
    for (const [type, rep] of Object.entries(reps)) expect(parseMysqlType(type).rep, type).toBe(rep)
    expect(parseMysqlType('no_such_type')).toMatchObject({ kind: 'opaque', rep: 'opaque' })
    expect(parseMysqlType('')).toMatchObject({ kind: 'opaque', rep: 'opaque' })
    expect(parseMysqlType("'; DROP TABLE x; --").kind).toBe('opaque')
  })
})

describe('mysqlTypeInfo', () => {
  it('describes every type of every list with operators and functions of the vocabulary', () => {
    const servers = [
      { vendor: 'mysql', version: 50744 },
      { vendor: 'mysql', version: 80413 },
      { vendor: 'mysql', version: 90100 },
      { vendor: 'mariadb', version: 100432 },
      { vendor: 'mariadb', version: 110414 },
    ] as const
    for (const server of servers) {
      const groups = mysqlTypeGroups(server)
      expect(groups.length).toBeGreaterThan(3)
      for (const group of groups) {
        expect(group.label).not.toBe('')
        for (const { nativeType } of group.types) {
          const info = mysqlTypeInfo(nativeType)
          expect(info.nativeType).toBe(nativeType)
          expect(info.rep, nativeType).not.toBe('opaque')
          expect(REPRESENTATIONS).toContain(info.rep)
          expect(TYPE_EDITORS).toContain(info.editor)
          for (const o of info.operators)
            expect(MYSQL_OPERATORS.has(o.op), `${nativeType} ${o.op}`).toBe(true)
          for (const f of info.functions) {
            expect(MYSQL_VALUE_FUNCTIONS[f.name], f.name).toBeTypeOf('function')
            expect(f.takesValue).toBe(MYSQL_UNARY_FUNCTIONS.has(f.name))
          }
        }
      }
    }
  })

  it('lists what the flavour and version have', () => {
    const names = (vendor: 'mysql' | 'mariadb', version: number) =>
      mysqlTypeGroups({ vendor, version }).flatMap((g) => g.types.map((t) => t.nativeType))
    expect(names('mysql', 80413)).toContain('json')
    expect(names('mysql', 80413)).not.toContain('uuid')
    expect(names('mysql', 80413)).not.toContain('vector')
    expect(names('mysql', 90100)).toContain('vector')
    expect(names('mariadb', 110414)).toEqual(expect.arrayContaining(['uuid', 'inet4', 'inet6', 'json']))
    const json = mysqlTypeGroups({ vendor: 'mariadb', version: 110414 })
      .flatMap((g) => g.types)
      .find((t) => t.nativeType === 'json')
    expect(json?.description).toMatch(/longtext/)
  })

  it('offers the editor of the type', () => {
    expect(mysqlTypeInfo('tinyint(1)').editor).toBe('checkbox')
    expect(mysqlTypeInfo('boolean').editor).toBe('checkbox')
    expect(mysqlTypeInfo('tinyint(4)').editor).not.toBe('checkbox')
    expect(mysqlTypeInfo("enum('a','b')").enumValues).toEqual(['a', 'b'])
    expect(mysqlTypeInfo('int').alignRight).toBe(true)
    expect(mysqlTypeInfo('text').alignRight).toBe(false)
  })
})

describe('mysqlLiteral', () => {
  it('writes NULL, numbers bare and everything that is not one quoted', () => {
    expect(literal(null, 'int')).toBe('NULL')
    expect(literal('42', 'int')).toBe('42')
    expect(literal('-9223372036854775808', 'bigint')).toBe('-9223372036854775808')
    expect(literal('1.5e-3', 'double')).toBe('1.5e-3')
    expect(literal('.5', 'decimal(3,2)')).toBe('.5')
    // the server decides what text in a number column means; no text reaches the statement bare
    expect(literal('1 OR 1=1', 'int')).toBe("'1 OR 1=1'")
    expect(literal('0x10', 'int')).toBe("'0x10'")
    expect(literal('1e', 'int')).toBe("'1e'")
    expect(literal('', 'int')).toBe("''")
    expect(literal('2024', 'year')).toBe('2024')
  })

  it('writes text with the quoting it is given', () => {
    expect(literal('it\'s \\ "x"', 'varchar(10)')).toBe("'it\\'s \\\\ \\\"x\\\"'")
    const ansi = (t: string) => quoteString(t, { noBackslashEscapes: true })
    expect(mysqlLiteral("it's \\", parseMysqlType('text'), ansi)).toBe("'it''s \\'")
    expect(literal('2024-02-29', 'date')).toBe("'2024-02-29'")
    expect(literal('{"a":1}', 'json')).toBe('\'{\\"a\\":1}\'')
  })

  it('writes bytes as a hexadecimal literal', () => {
    expect(literal(bytes(0, 255, 39), 'blob')).toBe('0x00ff27')
    expect(literal(bytes(), 'varbinary(8)')).toBe("''")
    expect(literal('abc', 'blob')).toBe("'abc'")
    // bytes for a text column are text when they are UTF-8
    expect(literal(bytes(0xc3, 0xbc), 'text')).toBe("'ü'")
    expect(literal(bytes(0xff, 0xfe), 'text')).toBe('0xfffe')
  })

  it('writes a BIT value as a number', () => {
    expect(literal(bytes(0, 5), 'bit(12)')).toBe('5')
    expect(literal(bytes(), 'bit(1)')).toBe('0')
    expect(literal(bytes(255, 255, 255, 255, 255, 255, 255, 255), 'bit(64)')).toBe('18446744073709551615')
    expect(literal('101', 'bit(8)')).toBe("b'101'")
    expect(literal('42', 'bit(8)')).toBe('42')
    expect(literal("1' OR '1", 'bit(8)')).toBe("'1\\' OR \\'1'")
    expect(() => literal(bytes(1, 2, 3, 4, 5, 6, 7, 8, 9), 'bit(64)')).toThrow(/64 bits/)
  })

  it('writes geometry from text through the server and from bytes as they are stored', () => {
    expect(literal('POINT(1 2)', 'point')).toBe("ST_GeomFromText('POINT(1 2)')")
    expect(literal("x')", 'geometry')).toBe("ST_GeomFromText('x\\')')")
    expect(literal(bytes(0, 0, 0, 0, 1), 'geometry')).toBe('0x0000000001')
  })

  it('refuses a list or a document as a column value', () => {
    expect(() => literal(['a'] as never, 'text')).toThrow(/text or binary/)
    expect(() => literal({ a: 1 } as never, 'json')).toThrow(/text or binary/)
  })
})
