import { CAPABILITIES, descriptorIssues, isEngineError } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { MYSQL_STATIC_CAPABILITIES, mysqlDescriptor } from '../src/descriptor/index.ts'
import {
  columnMeta,
  flavorOf,
  mysqlCapabilities,
  mysqlErrorKind,
  mysqlSyntaxErrorPosition,
  normaliseMysqlError,
  serverIdentity,
  since,
  versionInt,
} from '../src/server/index.ts'

describe('descriptor', () => {
  it('is a valid engine descriptor', () => {
    expect(descriptorIssues(mysqlDescriptor)).toEqual([])
    expect(mysqlDescriptor.id).toBe('mysql')
    expect(mysqlDescriptor.namespaces).toEqual(['database'])
  })

  it('quotes identifiers with backticks', () => {
    expect(mysqlDescriptor.quoteIdentifier?.('a`b')).toBe('`a``b`')
  })

  it('declares only keys of the vocabulary, each once', () => {
    expect(new Set(MYSQL_STATIC_CAPABILITIES).size).toBe(MYSQL_STATIC_CAPABILITIES.length)
    for (const key of MYSQL_STATIC_CAPABILITIES) expect(CAPABILITIES).toContain(key)
  })
})

describe('version and flavour', () => {
  it('reads the version number as phpMyAdmin does', () => {
    expect(versionInt('8.4.2-log')).toBe(80402)
    expect(versionInt('10.11.6-MariaDB-1:10.11.6+maria~ubu2204')).toBe(101106)
    expect(versionInt('5.7')).toBe(50700)
    expect(versionInt('')).toBe(0)
  })

  it('tells the flavours apart', () => {
    expect(flavorOf('8.0.36', 'MySQL Community Server - GPL')).toBe('mysql')
    expect(flavorOf('10.11.6-MariaDB', 'mariadb.org binary distribution')).toBe('mariadb')
    expect(flavorOf('8.0.35-27', 'Percona Server (GPL), Release 27')).toBe('percona')
    expect(serverIdentity('10.4.2-MariaDB', 'x')).toEqual({
      flavor: 'mariadb',
      version: '10.4.2-MariaDB',
      versionInt: 100402,
      comment: 'x',
    })
  })

  it('since() takes a floor per flavour; null is never; Percona follows MySQL', () => {
    const has = since({ mysql: 50706, mariadb: 100402 })
    expect(has({ flavor: 'mysql', versionInt: 50705 })).toBe(false)
    expect(has({ flavor: 'mysql', versionInt: 50706 })).toBe(true)
    expect(has({ flavor: 'percona', versionInt: 80035 })).toBe(true)
    expect(has({ flavor: 'mariadb', versionInt: 100401 })).toBe(false)
    expect(has({ flavor: 'mariadb', versionInt: 100402 })).toBe(true)
    expect(since({ mysql: 80000, mariadb: null })({ flavor: 'mariadb', versionInt: 999999 })).toBe(false)
  })
})

describe('capabilities', () => {
  it('holds the static keys plus what the version adds', () => {
    const modern = mysqlCapabilities({ flavor: 'mysql', versionInt: 80402 })
    for (const key of MYSQL_STATIC_CAPABILITIES) expect(modern.has(key)).toBe(true)
    expect(modern.has('objects.event')).toBe(true)
    expect(modern.has('query.profiling')).toBe(true)
    const ancient = mysqlCapabilities({ flavor: 'mysql', versionInt: 50000 })
    expect(ancient.has('objects.event')).toBe(false)
    expect(ancient.has('query.profiling')).toBe(false)
    expect(ancient.has('query.sql')).toBe(true)
  })

  it('differs for MariaDB of a current version only in what one flavour alone has', () => {
    const mariadb = mysqlCapabilities({ flavor: 'mariadb', versionInt: 101106 }).toJSON()
    const mysql = mysqlCapabilities({ flavor: 'mysql', versionInt: 80402 }).toJSON()
    expect(mariadb.filter((k) => !mysql.includes(k))).toEqual(['activity.progress'])
    expect(mysql.filter((k) => !mariadb.includes(k))).toEqual(['storageEngines.disabled'])
  })
})

describe('error mapping', () => {
  it('classifies server error numbers', () => {
    expect(mysqlErrorKind(1045)).toBe('auth')
    expect(mysqlErrorKind(1142)).toBe('permission')
    expect(mysqlErrorKind(1146)).toBe('not-found')
    expect(mysqlErrorKind(1050)).toBe('conflict')
    expect(mysqlErrorKind(1064)).toBe('syntax')
    expect(mysqlErrorKind(1062)).toBe('constraint')
    expect(mysqlErrorKind(1317)).toBe('cancelled')
    expect(mysqlErrorKind(2002)).toBe('connection')
    expect(mysqlErrorKind(1205)).toBe('busy')
    expect(mysqlErrorKind(3572)).toBe('busy')
    expect(mysqlErrorKind(3024)).toBe('timeout')
    expect(mysqlErrorKind(1)).toBe('other')
  })

  it('places a syntax error where the server says the parser stopped', () => {
    const near = (text: string, line: number) =>
      `You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near '${text}' at line ${line}`
    const at = (statement: string, text: string, line: number) =>
      normaliseMysqlError({ errno: 1064, sqlState: '42000', sqlMessage: near(text, line) }, statement)
        ?.position
    expect(at('SELECT * FRM t', 'FRM t', 1)).toBe(9)
    // the line is the one the named text starts on: the same words earlier do not count
    expect(at('SELECT t\nFROM a\nWHER t = 1', 't = 1', 3)).toBe(21)
    // the statement ended where more was expected
    expect(at('SELECT 1 +', '', 1)).toBe(10)
    // a text with a quote and a line break in it
    expect(at("SELECT 'a' 'b'\n x y z", 'y z', 2)).toBe(18)
    // not found as it is, a line the statement does not have, or no statement at all
    expect(at('SELECT 1', 'nothing like it', 1)).toBeNull()
    expect(at('SELECT 1', '1', 5)).toBeNull()
    expect(normaliseMysqlError({ errno: 1064, sqlMessage: near('x', 1) })?.position).toBeNull()
    // only a syntax error has a place
    expect(
      normaliseMysqlError(
        { errno: 1146, sqlMessage: "Table 'a.b' doesn't exist near 'b' at line 1" },
        'SELECT b',
      )?.position,
    ).toBeNull()
    expect(mysqlSyntaxErrorPosition('no place named', 'SELECT 1')).toBeNull()
  })

  it('normalises a driver error and keeps number, state and statement', () => {
    const e = normaliseMysqlError(
      { errno: 1146, sqlState: '42S02', sqlMessage: "Table 'a.b' doesn't exist", message: 'x' },
      'SELECT 1 FROM b',
    )
    expect(isEngineError(e)).toBe(true)
    expect(e).toMatchObject({
      engine: 'mysql',
      kind: 'not-found',
      message: "Table 'a.b' doesn't exist",
      code: '1146',
      sqlState: '42S02',
      statement: 'SELECT 1 FROM b',
    })
  })

  it('maps network failures and ignores everything else', () => {
    expect(normaliseMysqlError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' })).toMatchObject({
      kind: 'connection',
      code: 'ECONNREFUSED',
    })
    expect(normaliseMysqlError({ code: 'ETIMEDOUT', message: 't' })?.kind).toBe('timeout')
    expect(normaliseMysqlError(new TypeError('nope'))).toBeNull()
    expect(normaliseMysqlError('nope')).toBeNull()
    expect(normaliseMysqlError(null)).toBeNull()
  })
})

describe('column metadata', () => {
  const flags = { notNull: false, unsigned: false, binary: false, enum: false, set: false }
  const field = (over: Record<string, unknown>) => ({
    name: 'c',
    orgName: 'c',
    orgTable: 't',
    db: 'd',
    type: 3,
    charsetNr: 255,
    ...over,
    flags: { ...flags, ...((over.flags as object | undefined) ?? {}) },
  })

  it('names the type and representation of protocol fields', () => {
    expect(columnMeta(field({ type: 3, flags: { unsigned: true, notNull: true } }), 1)).toMatchObject({
      name: 'c',
      nativeType: 'int unsigned',
      rep: 'integer',
      nullable: false,
    })
    expect(columnMeta(field({ type: 252 }), 1)).toMatchObject({ nativeType: 'text', rep: 'text' })
    expect(columnMeta(field({ type: 252, flags: { binary: true } }), 1)).toMatchObject({
      nativeType: 'blob',
      rep: 'bytes',
    })
    expect(columnMeta(field({ type: 253, flags: { binary: true } }), 1)).toMatchObject({
      nativeType: 'varbinary',
      rep: 'bytes',
    })
    expect(columnMeta(field({ type: 254, flags: { enum: true } }), 1)).toMatchObject({
      nativeType: 'enum',
      rep: 'enum',
    })
    expect(columnMeta(field({ type: 254, flags: { set: true } }), 1)).toMatchObject({
      nativeType: 'set',
      rep: 'text',
    })
    expect(columnMeta(field({ type: 245 }), 1).rep).toBe('json')
    expect(columnMeta(field({ type: 999 }), 1)).toMatchObject({ nativeType: '', rep: 'opaque' })
  })

  it('points at the source column when there is one', () => {
    const meta = columnMeta(field({}), 2)
    expect(meta.source?.field).toBe('c')
    expect(meta.source?.container.server).toBe(2)
    expect(meta.native).toBeDefined()
    expect(columnMeta(field({ orgTable: '', orgName: '' }), 2).source).toBeNull()
  })
})
