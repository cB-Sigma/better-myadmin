import { type TreeNode, refKey, serverRef } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { MysqlContainerDescription } from '../../src/server/index.ts'
import { type Harness, dbRef, dbScope, harness, named, q, tableRef } from './support.ts'

/** The catalogue over `information_schema`: every kind of object a database of the family has. */
const DB = named('catalog')
const list = { pos: 0, limit: 500 }
let h: Harness
let s: Session
let mariadb: boolean
let version: number

const labels = (nodes: TreeNode[], kind: string) => nodes.filter((n) => n.kind === kind).map((n) => n.label)
const describe_ = async (table: string, kind = 'table') =>
  (await h.engine.catalog.describe(s, tableRef(DB, table, kind))) as MysqlContainerDescription

beforeAll(async () => {
  h = harness()
  mariadb = await h.mariadb()
  version = await h.versionInt()
  const at = (name: string) => `${q(DB)}.${q(name)}`
  await h.run(
    `DROP DATABASE IF EXISTS ${q(DB)}`,
    `CREATE DATABASE ${q(DB)} DEFAULT CHARACTER SET utf8mb4`,
    `CREATE TABLE ${at('customers')} (
       id INT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'the number',
       email VARCHAR(120) NOT NULL,
       name VARCHAR(80) NULL DEFAULT 'nobody',
       born DATE NULL,
       name_upper VARCHAR(80) GENERATED ALWAYS AS (UPPER(name)) VIRTUAL,
       created TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       PRIMARY KEY (id), UNIQUE KEY by_email (email), KEY by_name (name(10), born)
     ) ENGINE=InnoDB AUTO_INCREMENT=100 COMMENT='who buys' COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE ${at('orders')} (
       id INT NOT NULL, customer_id INT UNSIGNED NOT NULL, total DECIMAL(10,2) NOT NULL DEFAULT 0.00,
       state ENUM('new','paid','it''s') NOT NULL DEFAULT 'new', doc JSON NULL,
       PRIMARY KEY (id),
       CONSTRAINT orders_customer FOREIGN KEY (customer_id) REFERENCES ${at('customers')} (id)
         ON DELETE CASCADE ON UPDATE RESTRICT,
       CONSTRAINT total_positive CHECK (total >= 0)
     ) ENGINE=InnoDB`,
    `CREATE TABLE ${at('log')} (at DATETIME NOT NULL, line TEXT) ENGINE=MyISAM`,
    `CREATE TABLE ${at('parts')} (id INT NOT NULL, y INT NOT NULL, PRIMARY KEY (id, y))
       PARTITION BY RANGE (y) (PARTITION p0 VALUES LESS THAN (2000), PARTITION p1 VALUES LESS THAN MAXVALUE)`,
    `CREATE TABLE ${at('Mixed Case')} (a INT)`,
    `CREATE VIEW ${at('paid')} AS SELECT id, total FROM ${at('orders')} WHERE state = 'paid'`,
    `CREATE VIEW ${at('totals')} AS SELECT customer_id, SUM(total) AS total FROM ${at('orders')} GROUP BY customer_id`,
    `CREATE TRIGGER ${at('orders_bi')} BEFORE INSERT ON ${at('orders')} FOR EACH ROW SET NEW.total = ABS(NEW.total)`,
    `CREATE FUNCTION ${at('twice')}(n INT) RETURNS INT DETERMINISTIC RETURN n * 2`,
    `CREATE PROCEDURE ${at('nothing')}() SELECT 1`,
    `CREATE EVENT ${at('yearly')} ON SCHEDULE EVERY 1 YEAR DISABLE DO SELECT 1`,
  )
  if (mariadb) {
    await h.run(
      `CREATE SEQUENCE ${at('numbers')} START WITH 5 INCREMENT BY 2`,
      `CREATE TABLE ${at('history')} (id INT PRIMARY KEY, v INT) WITH SYSTEM VERSIONING`,
    )
  }
  s = await h.engine.connector.open(h.request(dbScope(DB)))
})

afterAll(async () => {
  s?.release()
  await h.run(`DROP DATABASE IF EXISTS ${q(DB)}`).catch(() => {})
  await h.close()
})

describe('children', () => {
  it('lists every kind of object of a database, each under its own kind', async () => {
    const nodes = await h.engine.catalog.children(s, dbRef(DB), list)
    expect(labels(nodes, 'table').sort()).toEqual(
      ['Mixed Case', 'customers', 'log', 'orders', 'parts', ...(mariadb ? ['history'] : [])].sort(),
    )
    expect(labels(nodes, 'view').sort()).toEqual(['paid', 'totals'])
    expect(labels(nodes, 'function')).toEqual(['twice'])
    expect(labels(nodes, 'procedure')).toEqual(['nothing'])
    expect(labels(nodes, 'event')).toEqual(['yearly'])
    expect(labels(nodes, 'sequence')).toEqual(mariadb ? ['numbers'] : [])
    expect(new Set(nodes.map((n) => refKey(n.ref))).size).toBe(nodes.length)
    const customers = nodes.find((n) => n.label === 'customers')
    expect(customers?.hasChildren).toBe(true)
    expect(customers?.features).toEqual(expect.arrayContaining(['browse', 'insert', 'drop']))
    expect(nodes.find((n) => n.label === 'paid')?.features).not.toContain('insert')
  })

  it('marks what only MariaDB has: a sequence is its own kind, a system-versioned table a table', async () => {
    if (!mariadb) return
    const nodes = await h.engine.catalog.children(s, dbRef(DB), { ...list, kinds: ['table', 'sequence'] })
    const sequence = nodes.find((n) => n.label === 'numbers')
    expect(sequence).toMatchObject({ kind: 'sequence', hasChildren: false })
    expect(sequence?.ref.path[1]).toEqual({ kind: 'sequence', name: 'numbers' })
    const history = nodes.find((n) => n.label === 'history')
    expect(history?.kind).toBe('table')
    expect(history?.badges).toEqual([{ text: 'system-versioned' }])
    expect((await describe_('history')).native.systemVersioned).toBe(true)
    expect((await describe_('customers')).native.systemVersioned).toBe(false)
    expect(await h.engine.catalog.exists(s, tableRef(DB, 'numbers', 'sequence'))).toBe(true)
    // a sequence is not a record container
    expect(await h.engine.catalog.exists(s, tableRef(DB, 'numbers', 'table'))).toBe(false)
  })

  it('lists the columns, indexes, triggers and partitions of a table', async () => {
    const orders = await h.engine.catalog.children(s, tableRef(DB, 'orders'), list)
    expect(labels(orders, 'column')).toEqual(['id', 'customer_id', 'total', 'state', 'doc'])
    expect(labels(orders, 'index')).toEqual(expect.arrayContaining(['PRIMARY', 'orders_customer']))
    expect(labels(orders, 'trigger')).toEqual(['orders_bi'])
    expect(orders.find((n) => n.label === 'total')?.badges).toEqual([{ text: 'decimal(10,2)' }])
    const parts = await h.engine.catalog.children(s, tableRef(DB, 'parts'), { ...list, kinds: ['partition'] })
    expect(parts.map((n) => n.label)).toEqual(['p0', 'p1'])
    const columns = await h.engine.catalog.children(s, tableRef(DB, 'customers'), {
      pos: 1,
      limit: 2,
      kinds: ['column'],
    })
    expect(columns.map((n) => n.label)).toEqual(['email', 'name'])
    expect(columns[0]?.page).toEqual({ pos: 1, total: 6 })
  })

  it('tells a name from its neighbours in another case', async () => {
    expect(await h.engine.catalog.exists(s, tableRef(DB, 'Mixed Case'))).toBe(true)
    expect(await h.engine.catalog.exists(s, tableRef(DB, 'customers', 'view'))).toBe(false)
    expect(await h.engine.catalog.exists(s, tableRef(DB, 'paid', 'view'))).toBe(true)
    expect(await h.engine.catalog.exists(s, tableRef(DB, 'paid', 'table'))).toBe(false)
    expect(await h.engine.catalog.exists(s, dbRef(named('no_such_database')))).toBe(false)
  })
})

describe('describe', () => {
  it('describes fields with their types, defaults and generation', async () => {
    const d = await describe_('customers')
    expect(d.kind).toBe('table')
    expect(d.comment).toBe('who buys')
    const by = Object.fromEntries(d.fields.map((f) => [f.path[0], f]))
    expect(by.id).toMatchObject({ rep: 'integer', nullable: false, generated: false })
    // the display width is gone from MySQL 8.0.17 on; the type is the server's own text either way
    expect(by.id?.nativeType).toBe(!mariadb && version >= 80017 ? 'int unsigned' : 'int(10) unsigned')
    expect(by.id?.comment).toBe('the number')
    expect(by.email).toMatchObject({ nativeType: 'varchar(120)', rep: 'text', nullable: false })
    expect(by.name?.default).toMatch(/nobody/)
    expect(by.born).toMatchObject({ nativeType: 'date', rep: 'date', nullable: true })
    expect(by.name_upper?.generated).toBe(true)
    expect(by.created).toMatchObject({ rep: 'timestamp', nullable: false })
    expect(by.created?.default).toMatch(/current_timestamp/i)
  })

  it('describes keys and indexes: the primary key, unique keys, prefixes', async () => {
    const d = await describe_('customers')
    expect(d.keys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: null, primary: true, fields: [['id']] }),
        expect.objectContaining({ name: 'by_email', primary: false, fields: [['email']] }),
      ]),
    )
    expect(d.keys.map((k) => k.name)).not.toContain('by_name')
    expect(d.native).toMatchObject({ tableType: 'BASE TABLE', engine: 'InnoDB', updatable: true })
    expect(d.native.collation).toBe('utf8mb4_unicode_ci')
    expect(Number(d.native.autoIncrement)).toBeGreaterThanOrEqual(100)
    expect((await describe_('parts')).keys[0]?.fields).toEqual([['id'], ['y']])
    expect((await describe_('parts')).native.partitioning).toMatchObject({ count: 2, names: ['p0', 'p1'] })
    expect((await describe_('log')).native.engine).toBe('MyISAM')
  })

  it('describes foreign keys in both directions and check constraints', async () => {
    const orders = await describe_('orders')
    expect(orders.relations).toHaveLength(1)
    expect(orders.relations[0]).toMatchObject({
      name: 'orders_customer',
      fields: [['customer_id']],
      target: tableRef(DB, 'customers'),
      targetFields: [['id']],
    })
    const customers = await describe_('customers')
    expect(customers.referencedBy).toHaveLength(1)
    expect(customers.referencedBy[0]).toMatchObject({
      source: tableRef(DB, 'orders'),
      fields: [['customer_id']],
    })
    expect(orders.checks?.map((c) => c.name)).toEqual(['total_positive'])
    expect(orders.checks?.[0]?.expression).toMatch(/total/)
  })

  it('reads JSON as a document on both flavours, and leaves no constraint behind for it', async () => {
    const d = await describe_('orders')
    const doc = d.fields.find((f) => f.path[0] === 'doc')
    expect(doc?.rep).toBe(mariadb ? 'text' : 'json')
    if (mariadb) {
      expect(doc?.nativeType).toBe('longtext')
      expect(doc?.native?.json).toBe(true)
    } else expect(doc?.nativeType).toBe('json')
    expect(d.checks?.map((c) => c.name)).toEqual(['total_positive'])
    const state = d.fields.find((f) => f.path[0] === 'state')
    const info = await h.engine.types.describe(s, dbRef(DB), state?.nativeType ?? '')
    expect(info.enumValues).toEqual(['new', 'paid', "it's"])
  })

  it('describes views, and says which can be written through', async () => {
    const paid = await describe_('paid', 'view')
    expect(paid.kind).toBe('view')
    expect(paid.fields.map((f) => f.path)).toEqual([['id'], ['total']])
    expect(paid.keys).toEqual([])
    expect(paid.native.updatable).toBe(true)
    expect((await describe_('totals', 'view')).native.updatable).toBe(false)
  })
})

describe('search and completion', () => {
  it('finds objects of any kind by a part of their name, without reading it as a pattern', async () => {
    const hits = await h.engine.catalog.search(s, dbRef(DB), { text: 'ord', limit: 20 })
    expect(hits.map((n) => `${n.kind}:${n.label}`)).toEqual(expect.arrayContaining(['table:orders']))
    expect(await h.engine.catalog.search(s, dbRef(DB), { text: '%', limit: 20 })).toEqual([])
    expect((await h.engine.catalog.search(s, dbRef(DB), { text: 'e', limit: 2 })).length).toBeLessThanOrEqual(
      2,
    )
    const everywhere = await h.engine.catalog.search(s, serverRef(1), { text: named('catalog'), limit: 20 })
    expect(everywhere.map((n) => `${n.kind}:${n.label}`)).toContain(`database:${DB}`)
  })

  it('gives the editor the containers of a database with their columns', async () => {
    const schema = await h.engine.catalog.completion(s, dbRef(DB))
    const by = Object.fromEntries(
      schema.containers.map((c) => [`${c.kind}:${c.ref.path[1]?.name}`, c.fields]),
    )
    expect(by['table:orders']).toEqual(['id', 'customer_id', 'total', 'state', 'doc'])
    expect(by['view:paid']).toEqual(['id', 'total'])
    expect(by['table:Mixed Case']).toEqual(['a'])
    expect(schema.words).toEqual(expect.arrayContaining(['twice', 'nothing']))
  })
})
