/** The parts of the engine that need no server. */
import { binaryCell, descriptorIssues } from '@bettermyadmin/engine-api'
import tedious from 'tedious'
import { describe, expect, it } from 'vitest'
import {
  MIN_VERSION,
  MSSQL_TSQL,
  MssqlEngineError,
  MssqlParams,
  SUPPORTED_FROM,
  atLeastMajor,
  bindAs,
  compileMssqlFilter,
  createMssqlEngine,
  declaredType,
  fromServerMessage,
  kindOfNumber,
  mssqlDescriptor,
  mssqlIdentityOf,
  mssqlServerSettings,
  mssqlVersionInt,
  nameParts,
  normaliseMssqlError,
  paramOf,
  paramOfCell,
  realText,
  releaseName,
  specOf,
  tdsColumnMeta,
  typeInfo,
} from '../src/server/index.ts'

describe('descriptor', () => {
  it('is a valid descriptor of an engine with schemas', () => {
    expect(descriptorIssues(mssqlDescriptor)).toEqual([])
    expect(mssqlDescriptor.id).toBe('mssql')
    expect(mssqlDescriptor.quoteIdentifier?.('a]b')).toBe('[a]]b]')
  })

  it('builds an engine with the language ports', () => {
    const engine = createMssqlEngine()
    expect(engine.feature('sqlLanguage')).not.toBeNull()
    expect(engine.feature('queryLanguage')).not.toBeNull()
    expect(engine.descriptor).toBe(mssqlDescriptor)
  })
})

describe('server settings', () => {
  it('encrypts and checks the certificate unless told otherwise', () => {
    expect(mssqlServerSettings({ index: 1, engine: 'mssql' })).toMatchObject({
      host: 'localhost',
      port: 1433,
      defaultDatabase: 'master',
      encrypt: 'mandatory',
      trustServerCertificate: false,
      showSystemObjects: false,
    })
    expect(
      mssqlServerSettings({
        index: 1,
        engine: 'mssql',
        host: 'db',
        port: '14330',
        encrypt: 'strict',
        trust_server_certificate: true,
        default_database: 'app',
      }),
    ).toMatchObject({
      host: 'db',
      port: 14330,
      encrypt: 'strict',
      trustServerCertificate: true,
      defaultDatabase: 'app',
    })
    // an unknown word, or the string "true", does not weaken the connection
    expect(
      mssqlServerSettings({ index: 1, engine: 'mssql', encrypt: 'no', trust_server_certificate: 'true' }),
    ).toMatchObject({ encrypt: 'mandatory', trustServerCertificate: false })
  })
})

describe('version', () => {
  it('reads the product version and the edition', () => {
    const id = mssqlIdentityOf([
      '16.0.4335.1',
      '3',
      'Microsoft SQL Server 2022 (RTM-CU23)\n\tDeveloper Edition',
    ])
    expect(id).toEqual({
      flavor: 'sqlserver',
      version: '16.0.4335.1',
      versionInt: 16_004_335,
      comment: 'Microsoft SQL Server 2022 (RTM-CU23)',
    })
    expect(mssqlIdentityOf(['12.0.2000.8', '5', 'Microsoft SQL Azure']).flavor).toBe('azuresqldb')
    expect(mssqlIdentityOf(undefined).versionInt).toBe(0)
  })

  it('names the releases and orders them', () => {
    expect(releaseName(mssqlVersionInt(14, 0, 3456))).toBe('2017')
    expect(releaseName(mssqlVersionInt(17))).toBe('2025')
    expect(releaseName(mssqlVersionInt(99))).toBe('99')
    expect(MIN_VERSION).toBe(11_000_000)
    expect(SUPPORTED_FROM).toBe(14_000_000)
    expect(atLeastMajor({ versionInt: 15_004_000 }, 15)).toBe(true)
    expect(atLeastMajor({ versionInt: 15_004_000 }, 16)).toBe(false)
  })
})

describe('errors', () => {
  it('sorts server messages by number', () => {
    expect(kindOfNumber(18456)).toBe('auth')
    expect(kindOfNumber(4060)).toBe('not-found')
    expect(kindOfNumber(208)).toBe('not-found')
    expect(kindOfNumber(102)).toBe('syntax')
    expect(kindOfNumber(2627)).toBe('constraint')
    expect(kindOfNumber(547)).toBe('constraint')
    expect(kindOfNumber(245)).toBe('invalid-value')
    expect(kindOfNumber(9420)).toBe('invalid-value')
    expect(kindOfNumber(229)).toBe('permission')
    expect(kindOfNumber(1205)).toBe('conflict')
    expect(kindOfNumber(1222)).toBe('timeout')
    expect(kindOfNumber(50000)).toBe('other')
    expect(kindOfNumber(undefined)).toBe('other')
  })

  it('gives the line of a batch, and the procedure instead when one failed', () => {
    expect(
      fromServerMessage({ number: 102, message: "Incorrect syntax near ','.", lineNumber: 3 }, 'x'),
    ).toMatchObject({ engine: 'mssql', kind: 'syntax', code: '102', line: 3, detail: null, statement: 'x' })
    expect(
      fromServerMessage({ number: 8134, message: 'Divide by zero', lineNumber: 7, procName: 'dbo.calc' }),
    ).toMatchObject({ kind: 'other', line: null, detail: 'dbo.calc, line 7' })
    expect(fromServerMessage({ number: 208, message: 'Invalid object', lineNumber: 0 }).line).toBeNull()
  })

  it('takes the first of several messages of one batch', () => {
    const first = new tedious.RequestError("Incorrect syntax near '('.", 'EREQUEST')
    Object.assign(first, { number: 102, lineNumber: 2 })
    const second = new tedious.RequestError('Unclosed quotation mark', 'EREQUEST')
    Object.assign(second, { number: 105, lineNumber: 4 })
    expect(normaliseMssqlError(new AggregateError([first, second]), 'q')).toMatchObject({
      kind: 'syntax',
      code: '102',
      line: 2,
      statement: 'q',
    })
  })

  it('reads the errors of the driver itself', () => {
    expect(normaliseMssqlError(new tedious.RequestError('Canceled.', 'ECANCEL'))?.kind).toBe('cancelled')
    expect(normaliseMssqlError(new tedious.RequestError('Timeout', 'ETIMEOUT'))?.kind).toBe('timeout')
    expect(normaliseMssqlError(new tedious.ConnectionError('Failed to connect', 'ESOCKET'))).toMatchObject({
      kind: 'connection',
      code: 'ESOCKET',
    })
    expect(normaliseMssqlError(new tedious.ConnectionError('Login failed', 'ELOGIN'))?.kind).toBe('auth')
    const refused = Object.assign(new tedious.ConnectionError('Login failed', 'ELOGIN'), {
      server: { number: 4060, message: 'Cannot open database "nope"' },
    })
    expect(normaliseMssqlError(refused)).toMatchObject({ kind: 'not-found', code: '4060' })
    expect(normaliseMssqlError(new MssqlEngineError('conflict', 'gone'), 's')).toMatchObject({
      kind: 'conflict',
      message: 'gone',
      statement: 's',
    })
    expect(normaliseMssqlError(new TypeError('a bug'))).toBeNull()
  })
})

describe('result columns', () => {
  it('names the type the server sent', () => {
    expect(tdsColumnMeta({ colName: 'a', type: { name: 'IntN' }, dataLength: 8, flags: 1 })).toEqual({
      name: 'a',
      nativeType: 'bigint',
      rep: 'integer',
      nullable: true,
      source: null,
    })
    expect(tdsColumnMeta({ colName: 'b', type: { name: 'FloatN' }, dataLength: 4, flags: 0 })).toMatchObject({
      nativeType: 'real',
      rep: 'float',
      nullable: false,
    })
    expect(tdsColumnMeta({ colName: 'c', type: { name: 'MoneyN' }, dataLength: 4 })).toMatchObject({
      nativeType: 'smallmoney',
      nullable: null,
    })
    expect(tdsColumnMeta({ colName: 'd', type: { name: 'DateTimeN' }, dataLength: 4 }).nativeType).toBe(
      'smalldatetime',
    )
    expect(
      tdsColumnMeta({ colName: 'e', type: { name: 'UDT' }, udtInfo: { typeName: 'geography' } }),
    ).toMatchObject({ nativeType: 'geography', rep: 'bytes' })
    expect(tdsColumnMeta({ colName: 'f', type: { name: 'Variant' } }).rep).toBe('opaque')
  })

  it('prints a real as the shortest text that reads back the same', () => {
    expect(realText(Math.fround(0.1))).toBe('0.1')
    expect(realText(Math.fround(1234567.5))).toBe('1234567.5')
    expect(realText(16777216)).toBe('16777216')
    expect(realText(Math.fround(3.4028235e38))).toBe('3.4028235e+38')
    expect(realText(0)).toBe('0')
  })

  it('writes a declared type from the catalogue numbers', () => {
    expect(declaredType('nvarchar', 100, 0, 0)).toBe('nvarchar(50)')
    expect(declaredType('nvarchar', -1, 0, 0)).toBe('nvarchar(max)')
    expect(declaredType('varbinary', -1, 0, 0)).toBe('varbinary(max)')
    expect(declaredType('char', 3, 0, 0)).toBe('char(3)')
    expect(declaredType('decimal', 9, 18, 4)).toBe('decimal(18,4)')
    expect(declaredType('datetime2', 8, 27, 7)).toBe('datetime2(7)')
    expect(declaredType('int', 4, 10, 0)).toBe('int')
  })
})

describe('names', () => {
  it('reads the base name of a synonym', () => {
    expect(nameParts('[dbo].[t]')).toEqual(['dbo', 't'])
    expect(nameParts('[other db].[s].[a]]b]')).toEqual(['other db', 's', 'a]b'])
    expect(nameParts('srv.db.dbo.t')).toEqual(['srv', 'db', 'dbo', 't'])
    expect(nameParts('"q""x".t')).toEqual(['q"x', 't'])
    expect(nameParts('[a].')).toBeNull()
    expect(nameParts('[a] [b]')).toBeNull()
    expect(nameParts('')).toBeNull()
  })
})

describe('types', () => {
  it('reads a type by its base name', () => {
    expect(specOf('nvarchar(max)').rep).toBe('text')
    expect(specOf('DECIMAL(18,4)').rep).toBe('decimal')
    expect(specOf('rowversion')).toBe(specOf('timestamp'))
    expect(typeInfo('rowversion').readOnly).toBeDefined()
    expect(specOf('dbo.unknown').rep).toBe('opaque')
    expect(typeInfo('uniqueidentifier').functions).toContainEqual({ name: 'NEWID()', takesValue: false })
    expect(typeInfo('int').alignRight).toBe(true)
  })
})

describe('parameters and filters', () => {
  const columns = new Map(
    [
      ['id', 'int'],
      ['name', 'nvarchar(50)'],
      ['v', 'sql_variant'],
      ['x', 'xml'],
    ].map(([name, t]) => [
      name as string,
      { name: name as string, nativeType: t as string, baseType: t as string },
    ]),
  )
  const compile = (filter: Parameters<typeof compileMssqlFilter>[0], raw = true) => {
    const params = new MssqlParams()
    return [compileMssqlFilter(filter, columns, params, raw), params.values] as const
  }

  it('sends text as text and bytes as bytes', () => {
    expect(paramOf('1')).toBe('1')
    expect(paramOf(null)).toBeNull()
    expect(paramOf(binaryCell(new Uint8Array([1, 2])))).toEqual(new Uint8Array([1, 2]))
    expect(() => paramOf({ list: ['a'] })).toThrow(MssqlEngineError)
    expect(paramOfCell('x')).toBe('x')
    expect(() => paramOfCell({ list: ['a'] })).toThrow(/text, null or bytes/)
    expect(bindAs('int', '@p0')).toBe('@p0')
    expect(bindAs('sql_variant', '@p0')).toBe('CAST(@p0 AS nvarchar(4000))')
  })

  it('compiles comparisons with parameters, never with the value in the text', () => {
    expect(compile(null)).toEqual(['1 = 1', []])
    expect(compile({ field: ['id'], op: 'eq', value: '1; DROP TABLE t --' })).toEqual([
      '[id] = @p0',
      ['1; DROP TABLE t --'],
    ])
    expect(
      compile({
        and: [
          { field: ['id'], op: 'in', values: ['1', '2'] },
          {
            or: [
              { field: ['name'], op: 'isNull' },
              { not: { field: ['id'], op: 'between', values: ['3', '4'] } },
            ],
          },
        ],
      }),
    ).toEqual([
      '([id] IN (@p0, @p1) AND ([name] IS NULL OR NOT ([id] BETWEEN @p2 AND @p3)))',
      ['1', '2', '3', '4'],
    ])
    expect(compile({ and: [] })[0]).toBe('1 = 1')
    expect(compile({ or: [] })[0]).toBe('1 = 0')
    expect(compile({ field: ['v'], op: 'eq', value: 'a' })[0]).toBe('[v] = CAST(@p0 AS nvarchar(4000))')
  })

  it('escapes what LIKE reads as a pattern', () => {
    const [sql, values] = compile({ field: ['name'], op: 'contains', value: '50%_[x]' })
    expect(sql).toBe('[name] LIKE @p0')
    expect(values).toHaveLength(1)
    expect(values[0]).toMatch(/^%.*%$/)
    expect(values[0]).not.toBe('%50%_[x]%')
    expect(compile({ field: ['name'], op: 'startsWith', value: 'a' })[1]).toEqual(['a%'])
    expect(compile({ field: ['name'], op: 'endsWith', value: 'a' })[1]).toEqual(['%a'])
  })

  it('refuses what is not a field, an operator of the type or a value', () => {
    expect(() => compile({ field: ['nope'], op: 'eq', value: '1' })).toThrow(/no field/)
    expect(() => compile({ field: ['id', 'a'], op: 'eq', value: '1' })).toThrow(/no field/)
    expect(() => compile({ field: ['x'], op: 'lt', value: '1' })).toThrow(/operator/)
    expect(() => compile({ field: ['id'], op: 'eq' })).toThrow(/takes a value/)
    expect(() => compile({ field: ['id'], op: 'between', values: ['1'] })).toThrow(/2 or more/)
  })

  it('takes a raw filter only as one closed condition', () => {
    const raw = (text: string, language = MSSQL_TSQL) => ({ raw: { language, text } })
    expect(compile(raw("name = 'a' -- note"))[0]).toBe("(name = 'a' -- note\n)")
    expect(compile(raw("(id > 1) AND name LIKE ';'"))[0]).toContain("LIKE ';'")
    expect(() => compile(raw('1 = 1); DROP TABLE t --'))).toThrow(/one condition/)
    expect(() => compile(raw('1 = 1; DELETE FROM t'))).toThrow(/one condition/)
    expect(() => compile(raw('(1 = 1'))).toThrow(/unclosed parenthesis/)
    expect(() => compile(raw("name = 'a"))).toThrow(/unclosed string/)
    expect(() => compile(raw('1 = 1 /* open'))).toThrow(/unclosed/)
    expect(() => compile(raw('  '))).toThrow(/empty/)
    expect(() => compile(raw('1 = 1', 'sql:postgresql'))).toThrow(/T-SQL/)
    expect(() => compile(raw('1 = 1'), false)).toThrow(/not allowed/)
  })
})
