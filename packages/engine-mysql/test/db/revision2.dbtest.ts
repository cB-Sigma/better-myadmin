import type { Cell, ColumnMeta } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MYSQL_SQL } from '../../src/server/index.ts'
import { type Harness, collect, dbRef, dbScope, harness, named, q, tableRef } from './support.ts'

/**
 * What revision 2 of the engine interface added, on a real server: definitions, the identity of a
 * query result's rows, the session's account, a container by its name, the place of a syntax error.
 */
const DB = named('rev2')
let h: Harness
let s: Session
let mariadb: boolean

/** One statement through the session: its columns and rows. */
async function result(text: string): Promise<{ columns: ColumnMeta[]; rows: Cell[][] }> {
  let columns: ColumnMeta[] = []
  const rows: Cell[][] = []
  for (const item of await collect(s.execute({ language: MYSQL_SQL, text }))) {
    if (item.kind === 'columns') columns = item.columns
    else if (item.kind === 'rows') rows.push(...item.rows)
    else if (item.kind === 'error') throw new Error(item.error.message)
  }
  return { columns, rows }
}

beforeAll(async () => {
  h = harness()
  mariadb = await h.mariadb()
  const at = (name: string) => `${q(DB)}.${q(name)}`
  await h.run(
    `DROP DATABASE IF EXISTS ${q(DB)}`,
    `CREATE DATABASE ${q(DB)} DEFAULT CHARACTER SET utf8mb4`,
    `CREATE TABLE ${at('items')} (id INT NOT NULL, code VARBINARY(4) NOT NULL, label VARCHAR(20) NULL,
       PRIMARY KEY (id, code)) ENGINE=InnoDB`,
    `INSERT INTO ${at('items')} VALUES (1, x'00ff', 'one'), (2, 'ab', NULL)`,
    `CREATE TABLE ${at('loose')} (a INT NULL, b VARCHAR(10) NULL) ENGINE=InnoDB`,
    `INSERT INTO ${at('loose')} VALUES (1, 'x')`,
    `CREATE VIEW ${at('labelled')} AS SELECT id, label FROM ${at('items')} WHERE label IS NOT NULL`,
    `CREATE PROCEDURE ${at('two')}() BEGIN SELECT 1; SELECT '$$'; END`,
    `CREATE TRIGGER ${at('items_bi')} BEFORE INSERT ON ${at('items')} FOR EACH ROW SET NEW.label = TRIM(NEW.label)`,
  )
  s = await h.engine.connector.open(h.request(dbScope(DB)))
})
afterAll(async () => {
  s?.release()
  await h.run(`DROP DATABASE IF EXISTS ${q(DB)}`)
  await h.close()
})

describe('definitions', () => {
  const port = () => {
    const p = h.engine.feature('definitions')
    if (p === null) throw new Error('no definitions port')
    return p
  }

  it('is a port of the engine, with the capability and no options', async () => {
    expect((await h.engine.capabilities(s)).has('structure.definitions')).toBe(true)
    expect(port().options(s)).toEqual([])
  })

  it('writes a table, a view and a database as the server shows them', async () => {
    const table = await port().definition(s, tableRef(DB, 'items'))
    expect(table.warnings).toEqual([])
    expect(table.query.language).toBe(MYSQL_SQL)
    expect(table.query.text).toMatch(/^CREATE TABLE `items` \(/)
    expect(table.query.text).toMatch(/PRIMARY KEY \(`id`,`code`\)/)
    expect(table.query.text.endsWith(';\n')).toBe(true)
    const view = await port().definition(s, tableRef(DB, 'labelled', 'view'))
    expect(view.query.text).toMatch(/VIEW `?labelled`? AS select/i)
    const db = await port().definition(s, dbRef(DB))
    expect(db.query.text).toMatch(new RegExp(`^CREATE DATABASE \`${DB}\``))
  })

  it('wraps a body in a delimiter the body does not contain, and the script splits back', async () => {
    const proc = await port().definition(s, {
      server: 1,
      path: [...dbRef(DB).path, { kind: 'procedure', name: 'two' }],
    })
    expect(proc.query.text.startsWith('DELIMITER $$$\n')).toBe(true)
    expect(proc.query.text.endsWith('$$$\nDELIMITER ;\n')).toBe(true)
    const language = h.engine.feature('queryLanguage')
    const parts = language?.split(proc.query.text, s) ?? []
    expect(parts).toHaveLength(1)
    expect(parts[0]?.text).toMatch(/^CREATE .*PROCEDURE `two`\(\)/)
    const trigger = await port().definition(s, {
      server: 1,
      path: [...tableRef(DB, 'items').path, { kind: 'trigger', name: 'items_bi' }],
    })
    expect(trigger.query.text).toMatch(/TRIGGER .*`items_bi` BEFORE INSERT/)
  })

  it('refuses what it cannot script, and what does not exist is the server saying so', async () => {
    await expect(
      port().definition(s, {
        server: 1,
        path: [...tableRef(DB, 'items').path, { kind: 'column', name: 'id' }],
      }),
    ).rejects.toThrow(/no definition of a column/)
    await expect(port().definition(s, tableRef(DB, 'nope'))).rejects.toThrow(/doesn't exist/)
    await expect(port().definition(s, { server: 2, path: dbRef(DB).path })).rejects.toThrow(/another server/)
  })
})

describe('the identity of the rows of a query result', () => {
  const identify = async (table: string, text: string) => {
    const { columns, rows } = await result(text)
    const ids = await h.engine.data.identify?.(s, tableRef(DB, table), columns, rows)
    return { ids: ids ?? [], rows }
  }

  it('is the one the record page gives the same rows, bytes included', async () => {
    const page = await h.engine.data.browse(s, {
      container: tableRef(DB, 'items'),
      filter: null,
      sort: [{ field: ['id'], dir: 'asc' }],
      page: { offset: 0, limit: 10 },
    })
    const { ids } = await identify('items', 'SELECT label, code AS c, id FROM items ORDER BY id')
    expect(ids).toEqual(page.records.map((r) => r.id))
    expect(ids.every((id) => typeof id === 'string')).toBe(true)
    // and it addresses the record
    const one = await h.engine.data.get(s, tableRef(DB, 'items'), ids[0] as string)
    expect(JSON.stringify(one?.values)).toContain('"one"')
  })

  it('is none when a key column is missing, comes from an expression, or the table has no key', async () => {
    expect((await identify('items', 'SELECT id, label FROM items')).ids).toEqual([null, null])
    expect((await identify('items', 'SELECT id + 0 AS id, code FROM items')).ids).toEqual([null, null])
    expect((await identify('loose', 'SELECT a, b FROM loose')).ids).toEqual([null])
    expect((await identify('items', 'SELECT id, code FROM items WHERE 1 = 0')).ids).toEqual([])
  })
})

describe('the account, a container by name, the place of an error', () => {
  it('names the account without its host and knows an administrator', async () => {
    const account = await s.account?.()
    expect(account).toEqual({ user: h.request().creds.user, privileged: true })
  })

  it('resolves a table or a view by its name, and nothing else', async () => {
    const resolve = (name: string) => h.engine.catalog.resolveContainer?.(s, dbRef(DB), name)
    expect(await resolve('items')).toEqual(tableRef(DB, 'items'))
    expect(await resolve('labelled')).toEqual(tableRef(DB, 'labelled', 'view'))
    expect(await resolve('two')).toBeNull()
    expect(await resolve('nope')).toBeNull()
    expect(await h.engine.catalog.resolveContainer?.(s, tableRef(DB, 'items'), 'id')).toBeNull()
  })

  it('places a syntax error in the statement', async () => {
    const text = 'SELECT id,\n  label\nFRM items'
    const items = await collect(s.execute({ language: MYSQL_SQL, text }))
    const error = items.find((i) => i.kind === 'error')
    expect(error?.kind === 'error' && error.error).toMatchObject({
      kind: 'syntax',
      position: text.indexOf('items'),
    })
    const end = await collect(s.execute({ language: MYSQL_SQL, text: 'SELECT 1 +' }))
    expect(end[0]?.kind === 'error' && end[0].error.position).toBe('SELECT 1 +'.length)
    void mariadb
  })

  it('a session in a database is not handed to the next request', async () => {
    const first = await h.engine.connector.open(h.request(dbScope(DB)))
    const thread = first.target.threadId
    first.release()
    for (let i = 0; i < 3; i++) {
      const next = await h.engine.connector.open(h.request())
      try {
        expect(next.target.threadId).not.toBe(thread)
        const rows = await collect(next.execute({ language: MYSQL_SQL, text: 'SELECT DATABASE()' }))
        const got = rows.find((r) => r.kind === 'rows')
        expect(got?.kind === 'rows' && got.rows).toEqual([[null]])
      } finally {
        next.release()
      }
    }
  })
})
