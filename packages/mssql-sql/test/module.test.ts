import { describe, expect, it } from 'vitest'
import { changedObjects, moduleHeader, parametersWithDefault, rewriteModule } from '../src/index.ts'

describe('moduleHeader', () => {
  it('reads the verb, the kind and the name of a stored module', () => {
    expect(moduleHeader('create view [dbo].[v w] as select 1')).toMatchObject({
      kind: 'view',
      verb: 'CREATE',
      name: ['dbo', 'v w'],
      on: null,
    })
    expect(moduleHeader('-- note\nCREATE OR ALTER PROC p @a int AS SELECT @a')).toMatchObject({
      kind: 'procedure',
      verb: 'CREATE OR ALTER',
      name: ['p'],
    })
    expect(moduleHeader('ALTER FUNCTION s.f () RETURNS int AS BEGIN RETURN 1 END')).toMatchObject({
      kind: 'function',
      verb: 'ALTER',
      name: ['s', 'f'],
    })
    expect(moduleHeader('CREATE TRIGGER s.t ON s.[tab] AFTER INSERT AS RETURN')).toMatchObject({
      kind: 'trigger',
      name: ['s', 't'],
      on: ['s', 'tab'],
    })
    expect(moduleHeader('CREATE TRIGGER t ON DATABASE FOR CREATE_TABLE AS RETURN')?.on).toEqual(['DATABASE'])
    expect(moduleHeader('CREATE TABLE t (a int)')).toBeNull()
    expect(moduleHeader('SELECT 1')).toBeNull()
    expect(moduleHeader('')).toBeNull()
  })
})

describe('rewriteModule', () => {
  it('changes the verb and the name and leaves the body as it is written', () => {
    const text = '/* kept */ create   view v\nAS select [create view v] = 1 -- create view v'
    expect(rewriteModule(text, { verb: 'ALTER', name: ['s', 'new name'] })).toBe(
      '/* kept */ ALTER   view [s].[new name]\nAS select [create view v] = 1 -- create view v',
    )
    expect(rewriteModule('CREATE OR ALTER PROCEDURE dbo.p AS SELECT 1', { verb: 'CREATE' })).toBe(
      'CREATE PROCEDURE dbo.p AS SELECT 1',
    )
  })
  it('puts a trigger on another table', () => {
    expect(
      rewriteModule('CREATE TRIGGER t ON old AFTER INSERT AS RETURN', {
        verb: 'CREATE',
        name: ['s', 't2'],
        on: ['s', 'new'],
      }),
    ).toBe('CREATE TRIGGER [s].[t2] ON [s].[new] AFTER INSERT AS RETURN')
  })
  it('answers null for a text that is no module', () => {
    expect(rewriteModule('SELECT 1', { verb: 'ALTER' })).toBeNull()
  })
})

describe('parametersWithDefault', () => {
  it('finds the parameters the text gives a default, which the catalogue does not say', () => {
    const text =
      "CREATE PROCEDURE p @a int, @b int = 10, @c nvarchar(20) = N'x, @d = 1', @d int OUTPUT, @e varbinary(4) = NULL READONLY AS SELECT @a = 1"
    expect([...parametersWithDefault(text, ['@a', '@b', '@c', '@d', '@e'])].sort()).toEqual([
      '@b',
      '@c',
      '@e',
    ])
    expect([
      ...parametersWithDefault('CREATE FUNCTION f (@n int, @by int = 2) RETURNS int AS BEGIN RETURN @n END', [
        '@n',
        '@by',
      ]),
    ]).toEqual(['@by'])
  })
})

describe('changedObjects', () => {
  const of = (text: string) => changedObjects(text).map((c) => [c.name.join('.'), c.effect, c.operation])
  it('names the tables the statements of a batch write to', () => {
    expect(
      of('INSERT INTO dbo.t (a) VALUES (1); UPDATE [s].[u] SET a = 1; DELETE FROM v WHERE a = 1'),
    ).toEqual([
      ['dbo.t', 'data', 'INSERT'],
      ['s.u', 'data', 'UPDATE'],
      ['v', 'data', 'DELETE'],
    ])
    expect(of('TRUNCATE TABLE db.s.t')).toEqual([['db.s.t', 'data', 'TRUNCATE']])
    expect(of('MERGE INTO s.t AS x USING s.u AS y ON x.a = y.a WHEN MATCHED THEN UPDATE SET a = 1;')).toEqual(
      [['s.t', 'data', 'MERGE']],
    )
    expect(of('INSERT TOP (5) INTO t SELECT * FROM u')).toEqual([['t', 'data', 'INSERT']])
  })
  it('resolves an alias to the table of the FROM clause', () => {
    expect(of('UPDATE x SET a = 1 FROM s.t AS x JOIN s.u y ON y.a = x.a')).toEqual([
      ['s.t', 'data', 'UPDATE'],
    ])
    expect(of('DELETE y FROM s.t x JOIN s.u y ON y.a = x.a')).toEqual([['s.u', 'data', 'DELETE']])
  })
  it('names the table of a structure statement, and of what hangs on it', () => {
    expect(of('ALTER TABLE s.t ADD b int')).toEqual([['s.t', 'structure', 'ALTER TABLE']])
    expect(of('CREATE UNIQUE NONCLUSTERED INDEX ix ON s.t (a)')).toEqual([
      ['s.t', 'structure', 'CREATE INDEX'],
    ])
    expect(of('DROP INDEX ix ON s.t')).toEqual([['s.t', 'structure', 'DROP INDEX']])
    expect(of('DROP TABLE IF EXISTS a, s.b')).toEqual([
      ['a', 'structure', 'DROP TABLE'],
      ['s.b', 'structure', 'DROP TABLE'],
    ])
    expect(changedObjects('CREATE TABLE s.t (a int)')[0]).toMatchObject({ creates: true })
    expect(changedObjects('DROP TRIGGER s.tr')[0]).toMatchObject({
      viaTrigger: true,
      operation: 'DROP TRIGGER',
    })
  })
  it('takes the definition of a module for what it defines, not for what its body does', () => {
    expect(of('CREATE VIEW s.v AS SELECT * FROM s.t')).toEqual([['s.v', 'structure', 'CREATE VIEW']])
    expect(of('CREATE TRIGGER s.tr ON s.t AFTER INSERT AS UPDATE s.u SET a = 1')).toEqual([
      ['s.t', 'structure', 'CREATE TRIGGER'],
    ])
    expect(of('CREATE PROCEDURE p AS DELETE FROM s.t')).toEqual([])
  })
  it('leaves out variables, temporary tables and what changes nothing', () => {
    expect(
      of('INSERT INTO @t VALUES (1); INSERT #tmp VALUES (1); UPDATE STATISTICS s.t; SELECT * FROM s.t'),
    ).toEqual([])
    expect(of('SELECT FROM')).toEqual([])
    expect(of('')).toEqual([])
  })
})
