import { describe, expect, it } from 'vitest'
import { classifyBatch } from '../src/index.ts'

const of = (text: string) => {
  const i = classifyBatch(text)
  return { kind: i.kind, keyword: i.keyword, single: i.single, effect: i.effect, rows: i.returnsRows }
}

describe('classify', () => {
  it('describes a single query', () => {
    expect(of('SELECT 1')).toEqual({
      kind: 'select',
      keyword: 'SELECT',
      single: true,
      effect: 'read',
      rows: true,
    })
    expect(
      of('  -- c\n/* d */ select a, (select max(b) from u) from t where x in (select 1) order by a;'),
    ).toEqual({ kind: 'select', keyword: 'SELECT', single: true, effect: 'read', rows: true })
    expect(classifyBatch('SELECT 1 UNION ALL SELECT 2 EXCEPT SELECT 3')).toMatchObject({
      single: true,
      setOperator: true,
    })
    expect(classifyBatch('SELECT CASE WHEN a = 1 THEN 2 ELSE 3 END AS x FROM t')).toMatchObject({
      single: true,
    })
    expect(
      classifyBatch('SELECT a FROM t WITH (NOLOCK) ORDER BY a OFFSET 5 ROWS FETCH NEXT 5 ROWS ONLY'),
    ).toMatchObject({ single: true, hasOrderBy: true, hasOffset: true })
  })

  it('reads the clauses of a query at its top level only', () => {
    expect(classifyBatch('SELECT DISTINCT TOP (5) a FROM t')).toMatchObject({ distinct: true, hasTop: true })
    expect(classifyBatch('SELECT TOP 5 a FROM t')).toMatchObject({ distinct: false, hasTop: true })
    expect(classifyBatch('SELECT a FROM (SELECT TOP 5 a FROM t ORDER BY a) x')).toMatchObject({
      hasTop: false,
      hasOrderBy: false,
    })
    expect(classifyBatch('SELECT a FROM t FOR JSON PATH')).toMatchObject({ hasFor: true })
    expect(classifyBatch('SELECT a FROM t ORDER BY a OPTION (RECOMPILE)')).toMatchObject({
      hasOrderBy: true,
      hasOption: true,
    })
    expect(classifyBatch('SELECT a INTO #x FROM t')).toMatchObject({
      hasInto: true,
      returnsRows: false,
      effect: 'structure',
    })
  })

  it('finds the main statement of a common table expression', () => {
    expect(classifyBatch('WITH a AS (SELECT 1 AS x), b AS (SELECT x FROM a) SELECT * FROM b')).toMatchObject({
      kind: 'select',
      with: true,
      single: true,
      keyword: 'WITH SELECT',
      returnsRows: true,
    })
    expect(
      classifyBatch('WITH a AS (SELECT 1 AS x) DELETE FROM t WHERE id IN (SELECT x FROM a)'),
    ).toMatchObject({
      kind: 'delete',
      with: true,
      single: true,
      effect: 'data',
    })
  })

  it('finds more than one statement without a separator', () => {
    for (const text of [
      'SELECT 1 SELECT 2',
      'SELECT 1; SELECT 2',
      'SELECT 1\nUPDATE t SET a = 1',
      'DECLARE @x int = 1 SELECT @x',
      'SET NOCOUNT ON SELECT 1',
      'SELECT 1 EXEC p',
      'INSERT INTO t VALUES (1) SELECT 1',
      'INSERT INTO t SELECT 1 SELECT 2',
      'UPDATE t SET a = 1 SET NOCOUNT ON',
      'SELECT 1 PRINT 2',
      'USE shop SELECT 1',
      'SELECT a FROM t; WITH x AS (SELECT 1 AS a) SELECT * FROM x',
    ]) {
      expect(classifyBatch(text).single, text).toBe(false)
    }
  })

  it('takes one statement with words that could start another', () => {
    for (const text of [
      'INSERT INTO t (a) SELECT a FROM u UNION ALL SELECT 2',
      'INSERT INTO t EXEC p 1',
      'INSERT INTO t DEFAULT VALUES',
      'UPDATE t SET a = 1, b = (SELECT 2) FROM t JOIN u ON u.id = t.id WHERE t.x = 1',
      'DELETE TOP (1) FROM t OUTPUT deleted.id WHERE a = 1;',
      'ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES u (id) ON DELETE SET NULL ON UPDATE CASCADE',
      'ALTER TABLE t DROP COLUMN IF EXISTS a',
      'ALTER TABLE t ALTER COLUMN a int NOT NULL',
      'ALTER TABLE t ENABLE TRIGGER trg',
      'ALTER DATABASE shop SET RECOVERY SIMPLE',
      'ALTER INDEX ALL ON t REBUILD WITH (ONLINE = ON)',
      'DROP TABLE IF EXISTS t',
      'GRANT SELECT, INSERT, UPDATE, DELETE, EXECUTE ON SCHEMA::dbo TO app',
      'DECLARE c CURSOR FOR SELECT a FROM t FOR UPDATE OF a',
      'BEGIN TRANSACTION',
      'COMMIT TRAN',
      "EXEC sp_executesql N'SELECT 1; SELECT 2'",
      "BULK INSERT t FROM 'f.csv' WITH (FIRSTROW = 2)",
      'MERGE t USING u ON t.id = u.id WHEN MATCHED THEN UPDATE SET a = u.a WHEN NOT MATCHED THEN INSERT (id) VALUES (u.id);',
      'TRUNCATE TABLE t',
      "WAITFOR DELAY '00:00:01'",
      'CREATE TABLE t (a int DEFAULT 0, b AS (a + 1), CONSTRAINT c CHECK (a > 0))',
      'CREATE INDEX i ON t (a) INCLUDE (b) WHERE a > 0 WITH (FILLFACTOR = 80)',
    ]) {
      expect(classifyBatch(text).single, text).toBe(true)
    }
  })

  it('takes the rest of a batch as the body of a module', () => {
    const proc = classifyBatch(
      'CREATE OR ALTER PROCEDURE dbo.p @a int AS BEGIN SET NOCOUNT ON; SELECT 1; DELETE FROM t END',
    )
    expect(proc).toMatchObject({
      kind: 'ddl',
      keyword: 'CREATE PROCEDURE',
      module: true,
      single: true,
      effect: 'structure',
    })
    expect(classifyBatch('ALTER VIEW v AS SELECT 1 AS a')).toMatchObject({
      keyword: 'ALTER VIEW',
      module: true,
      returnsRows: false,
    })
    expect(classifyBatch('create trigger trg on t after insert, update as select 1')).toMatchObject({
      module: true,
    })
    expect(classifyBatch('CREATE FUNCTION f () RETURNS int AS BEGIN RETURN 1 END')).toMatchObject({
      module: true,
    })
    expect(classifyBatch('CREATE PROC p AS SELECT 1')).toMatchObject({ keyword: 'CREATE PROCEDURE' })
  })

  it('names the object of a definition statement', () => {
    expect(classifyBatch('CREATE UNIQUE NONCLUSTERED INDEX i ON t (a)').keyword).toBe('CREATE INDEX')
    expect(classifyBatch('DROP TABLE t').keyword).toBe('DROP TABLE')
    expect(classifyBatch('CREATE DATABASE shop')).toMatchObject({
      keyword: 'CREATE DATABASE',
      noTransaction: true,
    })
    expect(classifyBatch('ALTER DATABASE shop SET SINGLE_USER').noTransaction).toBe(true)
    expect(classifyBatch("BACKUP DATABASE shop TO DISK = 'x'")).toMatchObject({
      kind: 'utility',
      noTransaction: true,
    })
    expect(classifyBatch('CREATE TABLE t (a int)').noTransaction).toBe(false)
  })

  it('reads a batch that starts with a name as a procedure call', () => {
    expect(classifyBatch('sp_who')).toMatchObject({
      kind: 'exec',
      procedure: 'sp_who',
      single: true,
      returnsRows: null,
    })
    expect(classifyBatch("sp_help 'dbo.t'")).toMatchObject({
      kind: 'exec',
      procedure: 'sp_help',
      single: true,
    })
    expect(classifyBatch('[my proc] @a = 1, @b = DEFAULT')).toMatchObject({
      procedure: 'my proc',
      single: true,
    })
    // a misspelt keyword is a name too: the server answers "could not find stored procedure"
    expect(classifyBatch('SELEC 1')).toMatchObject({ kind: 'exec', procedure: 'SELEC', effect: 'other' })
    expect(classifyBatch('sp_who SELECT 1')).toMatchObject({ kind: 'exec', single: false })
    // a reserved word that starts no statement is not a name
    expect(classifyBatch('FROM t')).toMatchObject({ kind: 'unknown', procedure: null, single: false })
  })

  it('reports the strongest effect of a batch', () => {
    expect(classifyBatch('SELECT 1 SELECT 2').effect).toBe('read')
    expect(classifyBatch('SELECT 1; SET NOCOUNT ON').effect).toBe('read')
    expect(classifyBatch('SET NOCOUNT ON').effect).toBe('session')
    expect(classifyBatch('USE shop').effect).toBe('session')
    expect(classifyBatch('BEGIN TRAN; UPDATE t SET a = 1; COMMIT').effect).toBe('data')
    expect(classifyBatch('IF EXISTS (SELECT 1) DELETE FROM t').effect).toBe('data')
    expect(classifyBatch('SELECT 1; DROP TABLE t; DELETE FROM u').effect).toBe('structure')
    expect(classifyBatch('DECLARE @x int; EXEC p @x').effect).toBe('other')
    expect(classifyBatch('SELECT 1; SELECT a INTO #x FROM t').effect).toBe('structure')
    expect(classifyBatch('INSERT INTO t SELECT 1').effect).toBe('data')
    expect(classifyBatch('').effect).toBe('read')
    expect(classifyBatch('-- nothing').effect).toBe('read')
  })

  it('says whether rows come back', () => {
    expect(classifyBatch('UPDATE t SET a = 1').returnsRows).toBe(false)
    expect(classifyBatch('UPDATE t SET a = 1 OUTPUT inserted.a').returnsRows).toBe(null)
    expect(classifyBatch('EXEC p').returnsRows).toBe(null)
    expect(classifyBatch('DECLARE @x int = 1; SELECT @x').returnsRows).toBe(null)
    expect(classifyBatch('BEGIN TRAN; UPDATE t SET a = 1; COMMIT').returnsRows).toBe(false)
    expect(classifyBatch('DBCC CHECKDB').returnsRows).toBe(null)
  })

  it('names the database of a USE', () => {
    expect(classifyBatch('USE shop').use).toBe('shop')
    expect(classifyBatch('use [my db];').use).toBe('my db')
    expect(classifyBatch('USE shop SELECT 1').use).toBe(null)
  })

  it('does not take blocks and conditions as one statement', () => {
    for (const text of [
      'IF 1 = 1 SELECT 1',
      'BEGIN SELECT 1 END',
      'WHILE 1 = 0 BREAK',
      'BEGIN TRY SELECT 1 END TRY BEGIN CATCH END CATCH',
    ]) {
      expect(classifyBatch(text), text).toMatchObject({ kind: 'control', single: false })
    }
  })
})
