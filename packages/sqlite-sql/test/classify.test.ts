import { describe, expect, it } from 'vitest'
import { classifyStatement } from '../src/index.ts'

describe('statement classification', () => {
  it('names the kind, the rows and the effect', () => {
    const facts = (sql: string) => {
      const f = classifyStatement(sql)
      return [f.kind, f.returnsRows, f.effect]
    }
    expect(facts('SELECT 1')).toEqual(['select', true, 'read'])
    expect(facts('  -- c\n ;; values (1)')).toEqual(['select', true, 'read'])
    expect(facts('WITH x AS (SELECT 1) SELECT * FROM x')).toEqual(['select', true, 'read'])
    expect(facts('WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x')).toEqual(['insert', false, 'data'])
    expect(facts('REPLACE INTO t VALUES (1)')).toEqual(['insert', false, 'data'])
    expect(facts('UPDATE t SET a = 1 RETURNING a')).toEqual(['update', true, 'data'])
    expect(facts('DELETE FROM t')).toEqual(['delete', false, 'data'])
    expect(facts('CREATE TABLE t(a)')).toEqual(['ddl', false, 'structure'])
    expect(facts('BEGIN IMMEDIATE')).toEqual(['transaction', false, 'session'])
    expect(facts('EXPLAIN QUERY PLAN DELETE FROM t')).toEqual(['explain', true, 'read'])
    expect(facts('ANALYZE')).toEqual(['utility', false, 'other'])
    expect(facts('')).toEqual(['unknown', null, 'other'])
    expect(facts('42')).toEqual(['unknown', null, 'other'])
  })

  it('an explained PRAGMA is still a PRAGMA: SQLite acts on it while compiling it', () => {
    const of = (sql: string) => {
      const f = classifyStatement(sql)
      return [f.kind, f.explain, f.effect, f.pragma]
    }
    expect(of('EXPLAIN PRAGMA foreign_keys = OFF')).toEqual([
      'explain',
      true,
      'session',
      { schema: null, name: 'foreign_keys', assigns: true },
    ])
    expect(of("explain query plan pragma main.temp_store_directory('/tmp')")).toEqual([
      'explain',
      true,
      'session',
      { schema: 'main', name: 'temp_store_directory', assigns: true },
    ])
    expect(of('EXPLAIN /* c */ PRAGMA table_info(t)')).toEqual([
      'explain',
      true,
      'read',
      { schema: null, name: 'table_info', assigns: false },
    ])
    expect(of('EXPLAIN QUERY PLAN SELECT 1')).toEqual(['explain', true, 'read', null])
    // a column of that name is no PRAGMA
    expect(of('EXPLAIN SELECT pragma FROM t')).toEqual(['explain', true, 'read', null])
  })

  it('names what a definition statement makes', () => {
    const object = (sql: string) => classifyStatement(sql).object
    expect(object('CREATE TEMP TABLE t(a)')).toBe('TABLE')
    expect(object('CREATE UNIQUE INDEX IF NOT EXISTS i ON t(a)')).toBe('UNIQUE INDEX')
    expect(object('CREATE VIRTUAL TABLE v USING fts5(a)')).toBe('VIRTUAL TABLE')
    expect(object('CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END')).toBe('TRIGGER')
    expect(object('DROP VIEW v')).toBe('VIEW')
    expect(object('ALTER TABLE t RENAME TO u')).toBe('TABLE')
  })

  it('finds the clauses of the statement itself', () => {
    const f = classifyStatement('SELECT (SELECT a FROM u ORDER BY a LIMIT 1) FROM t')
    expect([f.hasLimit, f.hasOrderBy, f.compound]).toEqual([false, false, false])
    const g = classifyStatement('SELECT 1 UNION SELECT 2 ORDER BY 1 LIMIT 3')
    expect([g.hasLimit, g.hasOrderBy, g.compound]).toEqual([true, true, true])
    expect(classifyStatement('SELECT \'limit\', "order" FROM t -- limit').hasLimit).toBe(false)
  })

  it('reads transactions', () => {
    const tx = (sql: string) => classifyStatement(sql).transaction
    expect(tx('BEGIN')).toBe('begin')
    expect(tx('END TRANSACTION')).toBe('commit')
    expect(tx('COMMIT')).toBe('commit')
    expect(tx('ROLLBACK TO x')).toBe('rollback')
    expect(tx('SAVEPOINT x')).toBe('savepoint')
    expect(tx('RELEASE x')).toBe('release')
    expect(tx('SELECT 1')).toBeNull()
  })

  it('reads a pragma', () => {
    expect(classifyStatement('PRAGMA journal_mode').pragma).toEqual({
      schema: null,
      name: 'journal_mode',
      assigns: false,
    })
    expect(classifyStatement('pragma main.Journal_Mode = wal').pragma).toEqual({
      schema: 'main',
      name: 'journal_mode',
      assigns: true,
    })
    expect(classifyStatement('PRAGMA table_info(t)').pragma?.assigns).toBe(false)
    expect(classifyStatement('PRAGMA temp_store_directory("/tmp")').pragma?.assigns).toBe(true)
    expect(classifyStatement('PRAGMA "temp_store_directory" = \'/tmp\'').pragma).toEqual({
      schema: null,
      name: 'temp_store_directory',
      assigns: true,
    })
    expect(classifyStatement('PRAGMA foreign_keys = 1').returnsRows).toBeNull()
  })

  it('reads what is attached, detached and written elsewhere', () => {
    expect(classifyStatement("ATTACH DATABASE 'a.db' AS other").attach).toEqual({
      file: 'a.db',
      alias: 'other',
    })
    expect(classifyStatement("attach 'it''s' as \"o t\"").attach).toEqual({ file: "it's", alias: 'o t' })
    // anything but one string constant is no file name the caller could check
    expect(classifyStatement("ATTACH 'a' || '.db' AS x").attach).toEqual({ file: null, alias: 'x' })
    expect(classifyStatement('ATTACH ?1 AS x').attach).toEqual({ file: null, alias: 'x' })
    expect(classifyStatement('ATTACH x AS y').attach).toEqual({ file: null, alias: 'y' })
    expect(classifyStatement("ATTACH ('a.db') AS y").attach?.file).toBeNull()
    expect(classifyStatement("/* c */ ; ATTACH/**/'a.db'/**/AS/**/y").attach).toEqual({
      file: 'a.db',
      alias: 'y',
    })
    expect(classifyStatement('DETACH DATABASE other').detach).toBe('other')
    expect(classifyStatement('DETACH "o t"').detach).toBe('o t')
    expect(classifyStatement("VACUUM main INTO 'copy.db'").vacuumInto).toBe(true)
    expect(classifyStatement('VACUUM').vacuumInto).toBe(false)
    expect(classifyStatement('VACUUM').noTransaction).toBe(true)
  })
})
