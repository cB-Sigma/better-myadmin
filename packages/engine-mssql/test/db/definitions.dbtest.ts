/**
 * The `definitions` port: what it writes for each kind of object, and a round trip: the statements
 * written for one database, run in an empty one, write the same statements again.
 */
import { type ObjectRef, ref } from '@bettermyadmin/engine-api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { admin, dropDatabase, freshDatabase, harness } from './support.ts'

const DB = `bmas_definitions_${process.pid}`
const COPY = `bmas_definitions_copy_${process.pid}`
const h = harness(DB)
const port = h.engine.feature('definitions')
const obj = (db: string, kind: string, name: string, schema = 'shop'): ObjectRef =>
  ref(1, ['database', db], ['schema', schema], [kind, name])

const FIXTURE = [
  'CREATE SCHEMA shop',
  'CREATE TYPE shop.phone FROM varchar(20) NOT NULL',
  `CREATE TABLE shop.customer (
     id int IDENTITY(10, 5) NOT NULL CONSTRAINT pk_customer PRIMARY KEY,
     email nvarchar(200) NOT NULL CONSTRAINT uq_customer_email UNIQUE,
     phone shop.phone NULL,
     name nvarchar(100) COLLATE Latin1_General_100_CS_AS NOT NULL CONSTRAINT df_name DEFAULT (N'unknown'),
     initial AS (LEFT(name, 1)),
     name_upper AS (UPPER(name)) PERSISTED NOT NULL,
     rv rowversion,
     price decimal(9, 2) NULL,
     CONSTRAINT ck_email CHECK (email LIKE '%@%')
   )`,
  `CREATE TABLE shop.[order] (
     id bigint NOT NULL,
     line smallint NOT NULL,
     customer_id int NOT NULL CONSTRAINT fk_order_customer REFERENCES shop.customer (id) ON DELETE CASCADE,
     total decimal(12, 2) NULL,
     CONSTRAINT pk_order PRIMARY KEY NONCLUSTERED (id, line DESC)
   )`,
  'CREATE CLUSTERED INDEX ix_order_customer ON shop.[order] (customer_id)',
  'CREATE INDEX ix_order_total ON shop.[order] (total DESC) INCLUDE (line) WHERE total IS NOT NULL',
  'CREATE VIEW shop.big_orders AS SELECT o.id, o.line, o.total FROM shop.[order] AS o WHERE o.total > 100',
  'CREATE PROCEDURE shop.add_customer @email nvarchar(200) AS INSERT shop.customer (email) VALUES (@email)',
  'CREATE FUNCTION shop.add2 (@a int) RETURNS int AS BEGIN RETURN @a + 2 END',
  'CREATE TRIGGER shop.customer_audit ON shop.customer AFTER INSERT AS BEGIN SET NOCOUNT ON END',
  'CREATE SYNONYM dbo.clients FOR shop.customer',
  'CREATE PROCEDURE shop.hidden WITH ENCRYPTION AS SELECT 1',
  'CREATE SEQUENCE shop.ticket AS int START WITH 100 INCREMENT BY 5 MAXVALUE 900 CYCLE NO CACHE',
  'CREATE SEQUENCE shop.big AS decimal(20,0) START WITH 1 CACHE 30',
]

/** The objects in the order their statements must run. */
const OBJECTS: [string, string, string?][] = [
  ['type', 'phone'],
  ['table', 'customer'],
  ['table', 'order'],
  ['view', 'big_orders'],
  ['procedure', 'add_customer'],
  ['function', 'add2'],
  ['trigger', 'customer_audit'],
  ['synonym', 'clients', 'dbo'],
  ['sequence', 'ticket'],
  ['sequence', 'big'],
]

const definition = (r: ObjectRef) =>
  h.using((s) => {
    if (port === null) throw new Error('no definitions port')
    return port.definition(s, r)
  })

/** Runs a script of GO-separated batches. */
const run = (db: string, script: string) =>
  admin(
    db,
    ...script
      .split(/^GO$/m)
      .map((b) => b.trim())
      .filter((b) => b !== ''),
  )

beforeAll(async () => {
  await freshDatabase(DB)
  await freshDatabase(COPY)
  await admin(DB, ...FIXTURE)
})

afterAll(async () => {
  await h.close()
  await dropDatabase(DB)
  await dropDatabase(COPY)
})

describe('definitions', () => {
  it('is a port of the engine, with the capability', () => {
    expect(port).not.toBeNull()
    expect(port?.options(null as never)).toEqual([])
  })

  it('writes a table from the catalogue', async () => {
    const d = await definition(obj(DB, 'table', 'customer'))
    expect(d.warnings).toEqual([])
    expect(d.query.language).toBe('sql:mssql')
    const text = d.query.text
    expect(text).toContain('CREATE TABLE [shop].[customer] (')
    expect(text).toContain('[id] int IDENTITY(10,5) NOT NULL')
    expect(text).toContain('[phone] [shop].[phone] NULL')
    expect(text).toContain(
      "[name] nvarchar(100) COLLATE Latin1_General_100_CS_AS NOT NULL CONSTRAINT [df_name] DEFAULT (N'unknown')",
    )
    expect(text).toContain('[initial] AS (left([name],(1)))')
    expect(text).toContain('[name_upper] AS (upper([name])) PERSISTED NOT NULL')
    expect(text).toContain('[rv] rowversion NOT NULL')
    expect(text).toContain('[price] decimal(9,2) NULL')
    expect(text).toContain('CONSTRAINT [pk_customer] PRIMARY KEY CLUSTERED ([id] ASC)')
    expect(text).toContain('CONSTRAINT [uq_customer_email] UNIQUE NONCLUSTERED ([email] ASC)')
    expect(text).toContain("CONSTRAINT [ck_email] CHECK ([email] like '%@%')")
    expect(text).toMatch(/\);\nGO\n$/)
  })

  it('writes references and the other indexes after the table', async () => {
    const text = (await definition(obj(DB, 'table', 'order'))).query.text
    expect(text).toContain('CONSTRAINT [pk_order] PRIMARY KEY NONCLUSTERED ([id] ASC, [line] DESC)')
    expect(text).toContain(
      'ALTER TABLE [shop].[order] ADD CONSTRAINT [fk_order_customer] FOREIGN KEY ([customer_id]) REFERENCES [shop].[customer] ([id]) ON DELETE CASCADE;',
    )
    expect(text).toContain(
      'CREATE CLUSTERED INDEX [ix_order_customer] ON [shop].[order] ([customer_id] ASC);',
    )
    expect(text).toContain(
      'CREATE NONCLUSTERED INDEX [ix_order_total] ON [shop].[order] ([total] DESC) INCLUDE ([line]) WHERE ([total] IS NOT NULL);',
    )
  })

  it('gives views, routines and triggers as they were written', async () => {
    const view = (await definition(obj(DB, 'view', 'big_orders'))).query.text
    expect(view).toBe(
      'SET ANSI_NULLS ON;\nGO\n\nSET QUOTED_IDENTIFIER ON;\nGO\n\nCREATE VIEW shop.big_orders AS SELECT o.id, o.line, o.total FROM shop.[order] AS o WHERE o.total > 100\nGO\n',
    )
    expect((await definition(obj(DB, 'function', 'add2'))).query.text).toContain(
      'CREATE FUNCTION shop.add2 (@a int) RETURNS int AS BEGIN RETURN @a + 2 END',
    )
    expect((await definition(obj(DB, 'trigger', 'customer_audit'))).query.text).toContain(
      'CREATE TRIGGER shop.customer_audit ON shop.customer AFTER INSERT',
    )
  })

  it('says when the server hides the text', async () => {
    const d = await definition(obj(DB, 'procedure', 'hidden'))
    expect(d.query.text).toBe('')
    expect(d.warnings).toEqual(['The definition of shop.hidden is encrypted: the server does not show it.'])
  })

  it('writes synonyms, alias types, schemas and databases', async () => {
    expect((await definition(obj(DB, 'synonym', 'clients', 'dbo'))).query.text).toBe(
      'CREATE SYNONYM [dbo].[clients] FOR [shop].[customer];\nGO\n',
    )
    expect((await definition(obj(DB, 'type', 'phone'))).query.text).toBe(
      'CREATE TYPE [shop].[phone] FROM varchar(20) NOT NULL;\nGO\n',
    )
    expect((await definition(ref(1, ['database', DB], ['schema', 'shop']))).query.text).toBe(
      'CREATE SCHEMA [shop] AUTHORIZATION [dbo];\nGO\n',
    )
    expect((await definition(ref(1, ['database', DB]))).query.text).toMatch(
      new RegExp(`^CREATE DATABASE \\[${DB}\\] COLLATE \\w+;\\nGO\\n$`),
    )
  })

  it('writes a sequence with every word, so that it is the same wherever it is made', async () => {
    expect((await definition(obj(DB, 'sequence', 'ticket'))).query.text).toBe(
      [
        'CREATE SEQUENCE [shop].[ticket] AS int',
        '    START WITH 100',
        '    INCREMENT BY 5',
        '    MINVALUE -2147483648',
        '    MAXVALUE 900',
        '    CYCLE',
        '    NO CACHE;',
        'GO',
        '',
      ].join('\n'),
    )
    const big = (await definition(obj(DB, 'sequence', 'big'))).query.text
    expect(big).toContain('CREATE SEQUENCE [shop].[big] AS decimal(20,0)')
    expect(big).toContain('CACHE 30;')
  })

  it('answers not-found for what is not there', async () => {
    await expect(definition(obj(DB, 'table', 'nothing'))).rejects.toMatchObject({ kind: 'not-found' })
    await expect(definition(obj(DB, 'view', 'customer'))).rejects.toMatchObject({ kind: 'not-found' })
    await expect(definition(obj(DB, 'index', 'pk_customer'))).rejects.toMatchObject({
      kind: 'other',
      extra: { sqlState: '0A000' },
    })
  })

  it('writes statements that recreate the objects', async () => {
    const original: string[] = []
    await run(COPY, (await definition(ref(1, ['database', DB], ['schema', 'shop']))).query.text)
    for (const [kind, name, schema] of OBJECTS) {
      const text = (await definition(obj(DB, kind, name, schema))).query.text
      original.push(text)
      await run(COPY, text)
    }
    const copied: string[] = []
    for (const [kind, name, schema] of OBJECTS)
      copied.push((await definition(obj(COPY, kind, name, schema))).query.text)
    expect(copied).toEqual(original)
  })
})
