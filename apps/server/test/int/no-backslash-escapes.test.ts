import { quoteString } from '@bettermyadmin/sql-gen'
import mysql from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MYSQL } from '../support/app.ts'

/**
 * Values in a session whose sql_mode has NO_BACKSLASH_ESCAPES, where a backslash is an ordinary
 * character and `\'` therefore ends the string (GHSA-f763-mv98-7rv9: the driver's client-side
 * formatting escaped with backslashes whatever the mode, up to mysql2 3.24.6).
 *
 * The application never gives the driver values to format: its statements are complete texts
 * written with `quoteString` (which takes the mode from the connection), or prepared on the server.
 * The driver's formatting is what the suites' own fixtures use, so all three ways are checked here
 * against the server: every value comes back as it was sent, and none of them ends its literal.
 */
const VALUES = [
  "\\' OR 1=1 -- ",
  "\\\\' OR '1'='1",
  "it's",
  'back\\slash',
  'trailing\\',
  '\\',
  "'",
  "''",
  '"double"',
  'nul\0byte',
  'line\nfeed\r\ttab',
  '\x1a',
  "\\'; DROP DATABASE nbe_it_must_not_exist; -- ",
  "ünïcödé \\' 🙂",
]

let conn: mysql.Connection
let pool: mysql.Pool

beforeAll(async () => {
  conn = await mysql.createConnection(MYSQL)
  await conn.query("SET SESSION sql_mode = CONCAT_WS(',', @@sql_mode, 'NO_BACKSLASH_ESCAPES')")
  pool = mysql.createPool({ ...MYSQL, connectionLimit: 1 })
})
afterAll(async () => {
  await conn?.end()
  await pool?.end()
})

/** The one value of a one-row result. */
const one = (res: unknown): unknown => (res as [Array<Record<string, unknown>>])[0][0]?.v

describe('NO_BACKSLASH_ESCAPES', () => {
  it('the session really is in that mode: a backslash is a character', async () => {
    expect(one(await conn.query("SELECT @@sql_mode LIKE '%NO_BACKSLASH_ESCAPES%' AS v"))).toBe(1)
    expect(one(await conn.query("SELECT LENGTH('\\n') AS v"))).toBe(2)
  })

  it("the driver's placeholders escape for the mode of the session", async () => {
    for (const value of VALUES) {
      expect(one(await conn.query('SELECT ? AS v', [value])), JSON.stringify(value)).toBe(value)
      expect(one(await conn.query({ sql: 'SELECT ? AS v', values: [value] })), JSON.stringify(value)).toBe(
        value,
      )
      // the text it sends is one literal, whatever the value
      expect(one(await conn.query(`SELECT ${conn.escape(value)} AS v`)), JSON.stringify(value)).toBe(value)
      expect(one(await conn.query(conn.format('SELECT ? AS v', [value]))), JSON.stringify(value)).toBe(value)
    }
  })

  it('named placeholders too', async () => {
    const named = await mysql.createConnection({ ...MYSQL, namedPlaceholders: true })
    try {
      await named.query("SET SESSION sql_mode = CONCAT_WS(',', @@sql_mode, 'NO_BACKSLASH_ESCAPES')")
      for (const value of VALUES) {
        expect(one(await named.query('SELECT :value AS v', { value })), JSON.stringify(value)).toBe(value)
      }
    } finally {
      await named.end()
    }
  })

  it('a connection that changes its mode is followed, in both directions', async () => {
    const c = await pool.getConnection()
    try {
      const value = "\\' OR 1=1 -- "
      await c.query("SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'")
      expect(one(await c.query('SELECT ? AS v', [value]))).toBe(value)
      await c.query("SET SESSION sql_mode = ''")
      expect(one(await c.query('SELECT ? AS v', [value]))).toBe(value)
      await c.query("SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'")
      expect(one(await c.query('SELECT ? AS v', [value]))).toBe(value)
    } finally {
      c.destroy()
    }
  })

  it("the application's own literals (quoteString with the connection's mode)", async () => {
    for (const value of VALUES) {
      const sql = `SELECT ${quoteString(value, { noBackslashEscapes: true })} AS v`
      expect(one(await conn.query(sql)), JSON.stringify(value)).toBe(value)
    }
    // and without the mode, on a connection of its own
    const plain = await mysql.createConnection(MYSQL)
    try {
      await plain.query("SET SESSION sql_mode = REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', '')")
      for (const value of VALUES) {
        expect(one(await plain.query(`SELECT ${quoteString(value)} AS v`)), JSON.stringify(value)).toBe(value)
      }
    } finally {
      await plain.end()
    }
  })

  it('a statement prepared on the server takes its values apart from the text', async () => {
    for (const value of VALUES) {
      expect(one(await conn.execute('SELECT ? AS v', [value])), JSON.stringify(value)).toBe(value)
    }
  })
})
