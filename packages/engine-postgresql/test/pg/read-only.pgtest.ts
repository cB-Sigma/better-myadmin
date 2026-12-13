import type { ResultItem } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import {
  admin,
  collect,
  dbScope,
  dropDatabase,
  freshDatabase,
  named,
  request,
  rowsOf,
  sql,
} from './support.ts'

/**
 * `ExecuteOptions.readOnly` on PostgreSQL: the statement runs in a read-only transaction the
 * server enforces, and nothing a statement can say gets it out of that transaction and on to a
 * change.
 */
const DB = named('read_only')
const engine = createPostgresqlEngine({ poolSize: 3 })
const { connector } = engine

let s: Session
const ro = (text: string, params?: readonly (string | null)[]) =>
  collect(s.execute(sql(text, params), { readOnly: true }))
const errorOf = (items: ResultItem[]) => {
  const last = items[items.length - 1]
  return last?.kind === 'error' ? last.error : null
}
const count = async () => rowsOf(await collect(s.execute(sql('SELECT count(*) FROM t'))))[0]?.[0]

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    DB,
    `CREATE TABLE t (id integer PRIMARY KEY, v text); INSERT INTO t VALUES (1, 'a'), (2, 'b');
     CREATE SEQUENCE sq;
     CREATE FUNCTION wipe() RETURNS integer LANGUAGE plpgsql AS $$ BEGIN DELETE FROM t; RETURN 1; END $$;
     CREATE PROCEDURE commits() LANGUAGE plpgsql AS $$ BEGIN COMMIT; DELETE FROM t; END $$`,
  )
  s = await connector.open(request(dbScope(DB, 'public')))
})

afterAll(async () => {
  s?.release()
  await connector.closeAll()
  await dropDatabase(DB)
})

describe('a read-only statement', () => {
  it('reads, with parameters too, and leaves the session idle', async () => {
    expect(rowsOf(await ro('SELECT v FROM t ORDER BY id'))).toEqual([['a'], ['b']])
    expect(rowsOf(await ro('SELECT v FROM t WHERE id = $1', ['2']))).toEqual([['b']])
    expect(rowsOf(await ro('SHOW transaction_read_only'))).toEqual([['on']])
    expect(s.transaction).toBe('idle')
    // and the session is read-write again for a statement that did not ask
    expect(rowsOf(await collect(s.execute(sql('SHOW transaction_read_only'))))).toEqual([['off']])
  })

  it.each([
    ['an insert', "INSERT INTO t VALUES (3, 'c')"],
    ['an update', "UPDATE t SET v = 'x'"],
    ['a delete', 'DELETE FROM t'],
    ['a truncate', 'TRUNCATE t'],
    ['a table', 'CREATE TABLE made (a integer)'],
    ['a drop', 'DROP TABLE t'],
    ['a change inside a WITH clause', 'WITH gone AS (DELETE FROM t RETURNING id) SELECT count(*) FROM gone'],
    ['a function that changes', 'SELECT wipe()'],
    ['a sequence', "SELECT nextval('sq')"],
    ['a comment', "COMMENT ON TABLE t IS 'x'"],
    ['a grant', 'GRANT SELECT ON t TO PUBLIC'],
    ['a role', 'CREATE ROLE bma_read_only_never'],
    ['a block that changes', 'DO $$ BEGIN DELETE FROM t; END $$'],
  ])('refuses %s as a permission error', async (_what, text) => {
    const error = errorOf(await ro(text))
    expect(error?.kind).toBe('permission')
    expect(error?.sqlState).toBe('25006')
    expect(s.transaction).toBe('idle')
    expect(await count()).toBe('2')
  })

  it.each([
    ['SET TRANSACTION READ WRITE', 'SET TRANSACTION READ WRITE'],
    ['the setting itself', 'SET transaction_read_only = off'],
    ['set_config', "SELECT set_config('transaction_read_only', 'off', true)"],
    ['a block that sets it and changes', 'DO $$ BEGIN SET TRANSACTION READ WRITE; DELETE FROM t; END $$'],
    [
      'set_config beside a change',
      "WITH w AS (SELECT set_config('transaction_read_only', 'off', true)), d AS (DELETE FROM t RETURNING 1) SELECT * FROM w, d",
    ],
  ])('cannot be made read-write by %s', async (_what, text) => {
    const error = errorOf(await ro(text))
    expect(error).not.toBeNull()
    expect(s.transaction).toBe('idle')
    expect(await count()).toBe('2')
  })

  it("takes one statement, by the server's own rule as well", async () => {
    for (const text of ['SELECT 1; DELETE FROM t', 'COMMIT; DELETE FROM t', '', '  -- nothing\n']) {
      const items = await ro(text)
      expect(items.map((i) => i.kind)).toEqual(['error'])
      expect(await count()).toBe('2')
    }
  })

  it('ends the transaction itself and nothing follows', async () => {
    for (const text of [
      'COMMIT',
      'ROLLBACK',
      'BEGIN',
      'END',
      'ROLLBACK TO SAVEPOINT bma_read_only_statement',
    ]) {
      const items = await ro(text)
      // no word of the engine's own statements around it reaches the reader
      expect(
        items.filter((i) => i.kind === 'notice' && /no transaction in progress/.test(i.message)),
      ).toEqual([])
      expect(s.transaction).toBe('idle')
    }
    // a procedure that commits is refused inside a transaction block
    expect(errorOf(await ro('CALL commits()'))).not.toBeNull()
    expect(s.transaction).toBe('idle')
    expect(await count()).toBe('2')
  })

  it('keeps nothing the statement set', async () => {
    await ro("SET search_path = 'pg_catalog'")
    await ro("SELECT set_config('bma.marker', 'x', false)")
    const after = rowsOf(
      await collect(
        s.execute(sql("SELECT current_setting('bma.marker', true), current_setting('search_path')")),
      ),
    )[0]
    expect(after?.[0] === null || after?.[0] === '').toBe(true)
    expect(after?.[1]).not.toBe('pg_catalog')
  })

  it('is refused inside a transaction and unbuffered, and runs nothing', async () => {
    const d = await connector.openDedicated(request(dbScope(DB, 'public')))
    try {
      await collect(d.execute(sql('BEGIN')))
      const inside = await collect(d.execute(sql('DELETE FROM t'), { readOnly: true }))
      expect(inside.map((i) => i.kind)).toEqual(['error'])
      expect(d.transaction).toBe('open')
      await collect(d.execute(sql('ROLLBACK')))
      const unbuffered = await collect(d.execute(sql('DELETE FROM t'), { readOnly: true, unbuffered: true }))
      expect(unbuffered.map((i) => i.kind)).toEqual(['error'])
    } finally {
      d.destroy()
    }
    expect(await count()).toBe('2')
  })

  it('reports a statement that fails for another reason as what it is', async () => {
    expect(errorOf(await ro('SELEC 1'))?.kind).toBe('syntax')
    expect(errorOf(await ro('SELECT * FROM nowhere'))?.kind).toBe('not-found')
    expect(s.transaction).toBe('idle')
    expect(rowsOf(await ro('SELECT 1'))).toEqual([['1']])
  })
})
