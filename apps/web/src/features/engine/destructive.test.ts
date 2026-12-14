import { describe, expect, it } from 'vitest'
import { blankQuoted, destructiveStatement } from './destructive.ts'

describe('destructiveStatement', () => {
  it.each([
    ['DROP TABLE t', 'DROP TABLE t'],
    ['drop view if exists v', 'drop view if exists v'],
    ['DROP INDEX i', 'DROP INDEX i'],
    ['DROP DATABASE d', 'DROP DATABASE d'],
    ['DROP SCHEMA s CASCADE', 'DROP SCHEMA s CASCADE'],
    ['TRUNCATE TABLE t', 'TRUNCATE TABLE t'],
    ['truncate t', 'truncate t'],
    ['ALTER TABLE t DROP COLUMN c', 'ALTER TABLE t DROP COLUMN c'],
    ['DELETE FROM t', 'DELETE FROM t'],
    ['DELETE t', 'DELETE t'],
    ['UPDATE t SET a = 1', 'UPDATE t SET a = 1'],
    [
      'UPDATE t SET a = (SELECT x FROM u WHERE u.id = 1)',
      'UPDATE t SET a = (SELECT x FROM u WHERE u.id = 1)',
    ],
    ['WITH c AS (SELECT 1 WHERE 1 = 1) DELETE FROM t', 'WITH c AS (SELECT 1 WHERE 1 = 1) DELETE FROM t'],
    ['SELECT 1; DELETE FROM t;', 'DELETE FROM t'],
    ['SELECT 1\nGO\nDROP TABLE t', 'DROP TABLE t'],
    ['SELECT 1\nDROP TABLE t', 'SELECT 1\nDROP TABLE t'],
  ])('asks about %j', (sql, asked) => {
    expect(destructiveStatement(sql)).toBe(asked)
  })

  it.each([
    'SELECT * FROM t',
    'DELETE FROM t WHERE id = 1',
    'UPDATE t SET a = 1 WHERE id = 2',
    "SELECT 'DROP TABLE t'",
    'SELECT "DROP TABLE t" FROM x',
    'SELECT 1 -- DROP TABLE t',
    'SELECT 1 /* DELETE FROM t */',
    'SELECT * FROM t FOR UPDATE',
    'INSERT INTO t VALUES (1) ON CONFLICT (id) DO UPDATE SET a = 2',
    'INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 2',
    'CREATE TABLE t (a INT REFERENCES u ON UPDATE CASCADE ON DELETE CASCADE)',
    'WITH c AS (DELETE FROM u WHERE x = 1 RETURNING *) SELECT * FROM c',
    'CREATE TRIGGER tr AFTER INSERT ON t BEGIN DELETE FROM log; END',
    'CREATE FUNCTION f() RETURNS void AS $$ DELETE FROM t $$ LANGUAGE sql',
    "SELECT 'it''s; DROP TABLE t'",
    'SELECT [DROP TABLE t] FROM x',
    'SELECT $1::int',
    '',
  ])('does not ask about %j', (sql) => {
    expect(destructiveStatement(sql)).toBeNull()
  })

  it('keeps offsets when it blanks quoted text', () => {
    const s = "a 'b;c' -- d\ne"
    const b = blankQuoted(s)
    expect(b.length).toBe(s.length)
    expect(b).toBe(`a${' '.repeat(s.indexOf('\n') - 1)}\ne`)
  })
})
