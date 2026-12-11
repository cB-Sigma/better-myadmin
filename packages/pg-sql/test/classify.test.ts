import { describe, expect, it } from 'vitest'
import { type StatementKind, classify, withLimit } from '../src/index.ts'

describe('classify', () => {
  it.each<[string, StatementKind, string]>([
    ['select 1', 'select', 'SELECT'],
    ['  /* c */ SELECT 1', 'select', 'SELECT'],
    ['(select 1) union (select 2)', 'select', 'SELECT'],
    ['values (1)', 'values', 'VALUES'],
    ['table t', 'table', 'TABLE'],
    ['insert into t values (1)', 'insert', 'INSERT'],
    ['update t set a = 1', 'update', 'UPDATE'],
    ['delete from t', 'delete', 'DELETE'],
    ['merge into t using s on true when matched then delete', 'merge', 'MERGE'],
    ['explain select 1', 'explain', 'EXPLAIN'],
    ['show all', 'show', 'SHOW'],
    ['set x = 1', 'set', 'SET'],
    ['reset all', 'set', 'RESET'],
    ['copy t to stdout', 'copy', 'COPY'],
    ['do $$ begin end $$', 'do', 'DO'],
    ['call p()', 'call', 'CALL'],
    ['begin', 'transaction', 'BEGIN'],
    ['start transaction', 'transaction', 'START TRANSACTION'],
    ['commit', 'transaction', 'COMMIT'],
    ['rollback to x', 'transaction', 'ROLLBACK'],
    ['savepoint a', 'transaction', 'SAVEPOINT'],
    ["commit prepared 'x'", 'transaction', 'COMMIT PREPARED'],
    ['create table t (a int)', 'ddl', 'CREATE TABLE'],
    ['create unique index concurrently i on t (a)', 'ddl', 'CREATE INDEX'],
    ['alter system set x = 1', 'ddl', 'ALTER SYSTEM'],
    ['refresh materialized view m', 'ddl', 'REFRESH MATERIALIZED VIEW'],
    ['grant select on t to u', 'ddl', 'GRANT'],
    ['truncate t', 'ddl', 'TRUNCATE'],
    ["comment on table t is 'x'", 'ddl', 'COMMENT'],
    ['vacuum t', 'utility', 'VACUUM'],
    ['analyze t', 'utility', 'ANALYZE'],
    ['execute s', 'utility', 'EXECUTE'],
    ['prepare s as select 1', 'utility', 'PREPARE'],
    ['listen x', 'utility', 'LISTEN'],
    ['lock table t', 'utility', 'LOCK'],
    ['checkpoint', 'utility', 'CHECKPOINT'],
    ['garbage here', 'unknown', 'GARBAGE'],
    ['', 'unknown', ''],
    ['-- nothing', 'unknown', ''],
  ])('%s is %s', (statement, kind, keyword) => {
    expect(classify(statement)).toMatchObject({ kind, keyword })
  })

  it('takes the kind of WITH … from the main statement', () => {
    expect(classify('with a as (select 1) select * from a')).toMatchObject({
      kind: 'select',
      with: true,
      returnsRows: true,
      readOnly: true,
      modifyingCte: false,
    })
    expect(classify('with a as (select 1) insert into t select * from a')).toMatchObject({
      kind: 'insert',
      with: true,
      returnsRows: false,
      readOnly: false,
    })
    expect(classify('with recursive a as (select 1) update t set x = 1 returning x')).toMatchObject({
      kind: 'update',
      with: true,
      returnsRows: true,
      hasReturning: true,
    })
    expect(
      classify('with a (x, y) as materialized (select 1, 2), b as (select 3) delete from t'),
    ).toMatchObject({
      kind: 'delete',
      with: true,
    })
  })

  it('sees a data change inside WITH', () => {
    expect(classify('with a as (delete from t returning *) select * from a')).toMatchObject({
      kind: 'select',
      returnsRows: true,
      readOnly: false,
      modifyingCte: true,
    })
    expect(classify('with a as (select 1) select * from a').modifyingCte).toBe(false)
  })

  it.each<[string, boolean | null]>([
    ['select 1', true],
    ['values (1)', true],
    ['table t', true],
    ['show all', true],
    ['explain select 1', true],
    ['explain analyze delete from t', true],
    ['fetch all from c', true],
    ['insert into t values (1) returning id', true],
    ['insert into t values (1)', false],
    ['update t set a = 1', false],
    ['delete from t', false],
    ['select * into t2 from t', false],
    ['create table t as select 1', false],
    ['declare c cursor for select 1', false],
    ['copy t to stdout', false],
    ['do $$ begin end $$', false],
    ['call p()', null],
    ['execute s', null],
  ])('%s returns rows: %s', (statement, returnsRows) => {
    expect(classify(statement).returnsRows).toBe(returnsRows)
  })

  it('knows which statements only read', () => {
    expect(classify('select 1').readOnly).toBe(true)
    expect(classify('show all').readOnly).toBe(true)
    expect(classify('explain select 1').readOnly).toBe(true)
    expect(classify('explain (analyze false) delete from t').readOnly).toBe(true)
    expect(classify('explain analyze delete from t').readOnly).toBe(false)
    expect(classify('explain (analyze, buffers) select 1').readOnly).toBe(false)
    expect(classify('select 1 for update').readOnly).toBe(false)
    expect(classify('select * into t2 from t').readOnly).toBe(false)
    expect(classify('insert into t values (1) returning *').readOnly).toBe(false)
    expect(classify('call p()').readOnly).toBe(false)
  })

  it.each<[string, boolean]>([
    ['vacuum t', true],
    ['vacuum (analyze) t', true],
    ['create database d', true],
    ['drop database d', true],
    ['alter database d set tablespace x', true],
    ["create tablespace x location '/x'", true],
    ['drop tablespace x', true],
    ['alter system set x = 1', true],
    ['create index concurrently i on t (a)', true],
    ['create unique index concurrently i on t (a)', true],
    ['drop index concurrently i', true],
    ['reindex table concurrently t', true],
    ['alter table t detach partition p concurrently', true],
    ['cluster', true],
    ["commit prepared 'x'", true],
    ['discard all', true],
    ["create subscription s connection 'x' publication p", true],
    ['drop subscription s', true],
    ['create index i on t (a)', false],
    ['reindex table t', false],
    ['cluster t using i', false],
    ['refresh materialized view concurrently m', false],
    ["alter type e add value 'x'", false],
    ['analyze t', false],
    ['discard plans', false],
    ['create table concurrently (a int)', false],
    ['select 1', false],
    ['commit', false],
  ])('%s cannot run in a transaction block: %s', (statement, expected) => {
    expect(classify(statement).noTransactionBlock).toBe(expected)
  })

  it('finds a limit only at the top level of the query', () => {
    expect(classify('select 1 limit 5').hasLimit).toBe(true)
    expect(classify('select 1 offset 3').hasLimit).toBe(true)
    expect(classify('select 1 fetch first 3 rows only').hasLimit).toBe(true)
    expect(classify('(select 1) union (select 2) limit 1').hasLimit).toBe(true)
    expect(classify('select 1').hasLimit).toBe(false)
    expect(classify('select (select 1 limit 1)').hasLimit).toBe(false)
    expect(classify('select * from (select 1 limit 2) x').hasLimit).toBe(false)
    expect(classify('with a as (select 1 limit 1) select * from a').hasLimit).toBe(false)
    expect(classify('select "limit" from t').hasLimit).toBe(false)
    expect(classify("select 'limit 1'").hasLimit).toBe(false)
    expect(classify('select 1 -- limit 1').hasLimit).toBe(false)
  })

  it('finds locking clauses and SELECT INTO', () => {
    expect(classify('select 1 for update')).toMatchObject({ hasLocking: true, returnsRows: true })
    expect(classify('select 1 for no key update skip locked').hasLocking).toBe(true)
    expect(classify('select 1 for share').hasLocking).toBe(true)
    expect(classify('select 1').hasLocking).toBe(false)
    expect(classify('select * into t2 from t')).toMatchObject({ hasInto: true, returnsRows: false })
    expect(classify('select * into temp t2 from t').hasInto).toBe(true)
    expect(classify('select 1').hasInto).toBe(false)
  })

  it('ignores a trailing semicolon and comments', () => {
    expect(classify('select 1;')).toEqual(classify('select 1'))
    expect(classify('/* a */ select 1 -- b\n;')).toEqual(classify('select 1'))
  })
})

describe('withLimit', () => {
  it('appends a limit to a plain query', () => {
    expect(withLimit('select 1', 10)).toBe('select 1\nLIMIT 10')
    expect(withLimit('table t', 5)).toBe('table t\nLIMIT 5')
    expect(withLimit('values (1),(2)', 1)).toBe('values (1),(2)\nLIMIT 1')
    expect(withLimit('(select 1) union (select 2)', 4)).toBe('(select 1) union (select 2)\nLIMIT 4')
    expect(withLimit('with a as (select 1) select * from a', 3)).toBe(
      'with a as (select 1) select * from a\nLIMIT 3',
    )
    expect(withLimit('select 1', 0)).toBe('select 1\nLIMIT 0')
  })

  it('adds the offset when there is one', () => {
    expect(withLimit('select 1', 10, 20)).toBe('select 1\nLIMIT 10 OFFSET 20')
    expect(withLimit('select 1', 10, 0)).toBe('select 1\nLIMIT 10')
  })

  it('leaves the terminator and trailing comments out', () => {
    expect(withLimit('select 1;', 10)).toBe('select 1\nLIMIT 10')
    expect(withLimit('select 1 /* c */ ;  ', 4)).toBe('select 1\nLIMIT 4')
    // a line comment at the end would otherwise swallow the clause
    expect(withLimit('select 1 -- c', 10)).toBe('select 1\nLIMIT 10')
  })

  it('wraps a query that has a limit or locking clause of its own', () => {
    expect(withLimit('select 1 limit 5', 10)).toBe(
      'SELECT * FROM (\nselect 1 limit 5\n) AS bma_page\nLIMIT 10',
    )
    expect(withLimit('select 1 offset 2', 4)).toBe(
      'SELECT * FROM (\nselect 1 offset 2\n) AS bma_page\nLIMIT 4',
    )
    expect(withLimit('select 1 fetch first 1 row only;', 4, 8)).toBe(
      'SELECT * FROM (\nselect 1 fetch first 1 row only\n) AS bma_page\nLIMIT 4 OFFSET 8',
    )
    expect(withLimit('select 1 for update', 10)).toBe(
      'SELECT * FROM (\nselect 1 for update\n) AS bma_page\nLIMIT 10',
    )
  })

  it('returns null for what cannot be limited', () => {
    expect(withLimit('insert into t values (1) returning *', 3)).toBeNull()
    expect(withLimit('update t set a = 1', 3)).toBeNull()
    expect(withLimit('explain select 1', 3)).toBeNull()
    expect(withLimit('show all', 3)).toBeNull()
    expect(withLimit('select * into x from t', 3)).toBeNull()
    expect(withLimit('with a as (delete from t returning *) select * from a', 3)).toBeNull()
    expect(withLimit('create table t as select 1', 3)).toBeNull()
    expect(withLimit('', 3)).toBeNull()
  })

  it('returns null for more than one statement or an unclosed token', () => {
    expect(withLimit('select 1; select 2', 4)).toBeNull()
    expect(withLimit('select 1; drop table t', 4)).toBeNull()
    expect(withLimit("select 'open", 4)).toBeNull()
    expect(withLimit('select 1 /* open', 4)).toBeNull()
  })

  it('rejects numbers that are not non-negative integers', () => {
    expect(() => withLimit('select 1', -1)).toThrow(RangeError)
    expect(() => withLimit('select 1', 1.5)).toThrow(RangeError)
    expect(() => withLimit('select 1', Number.NaN)).toThrow(RangeError)
    expect(() => withLimit('select 1', Number.POSITIVE_INFINITY)).toThrow(RangeError)
    expect(() => withLimit('select 1', 5, -1)).toThrow(RangeError)
    expect(() => withLimit('select 1', 5, 0.5)).toThrow(RangeError)
  })
})
