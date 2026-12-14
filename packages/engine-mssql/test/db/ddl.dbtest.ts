/**
 * The `ddl` port against a server: every kind is created, read back, altered and dropped by the
 * statements the port writes, and SQL Server's rules for altering a table (defaults, keys and
 * indexes bound to a column) are met by what it writes around the ALTER.
 */
import { type Cell, type ObjectRef, ref } from '@bettermyadmin/engine-api'
import type { DdlChange, ObjectProperties } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MSSQL_TSQL, type MssqlSession } from '../../src/server/index.ts'
import { admin, adminRows, dropDatabase, freshDatabase, harness, inDatabase } from './support.ts'

const DB = `bmas_ddl_${process.pid}`
const OTHER = `bmas_ddl_other_${process.pid}`
const MADE = `bmas_ddl_made_${process.pid}`
const h = harness(DB)
const ddl = h.engine.feature('ddl') as NonNullable<ReturnType<typeof h.engine.feature<'ddl'>>>
const at = (...path: [string, string][]): ObjectRef => ref(1, ['database', DB], ...path)
const inSchema = (kind: string, name: string, schema = 'app'): ObjectRef =>
  at(['schema', schema], [kind, name])
const onTable = (table: string, kind: string, name: string, schema = 'app'): ObjectRef =>
  at(['schema', schema], ['table', table], [kind, name])
const list = (rows: Record<string, Cell>[]): Cell => ({ list: rows.map((map) => ({ map })) })
const texts = (q: readonly { text: string }[]) => q.map((x) => x.text)

const create = (
  s: MssqlSession,
  r: ObjectRef,
  kind: string,
  values: Record<string, Cell>,
  options?: Record<string, Cell>,
) => ddl.apply(s, { ref: r, before: null, after: { kind, values }, ...(options ? { options } : {}) })
const alter = async (s: MssqlSession, r: ObjectRef, change: Record<string, Cell>) => {
  const before = await ddl.properties(s, r)
  return ddl.apply(s, {
    ref: r,
    before,
    after: { kind: before.kind, values: { ...before.values, ...change } },
  })
}
const drop = async (s: MssqlSession, r: ObjectRef, options?: Record<string, Cell>) =>
  ddl.apply(s, { ref: r, before: await ddl.properties(s, r), after: null, ...(options ? { options } : {}) })
const failure = async (fn: () => Promise<unknown>): Promise<string | null> => {
  try {
    await fn()
    return null
  } catch (e) {
    return (e as Error).message
  }
}
const scalar = async (text: string, db = DB) => (await adminRows(db, text))[0]?.[0] ?? null
const columnsOf = (v: ObjectProperties) =>
  (v.values.columns as { list: { map: Record<string, Cell> }[] }).list.map((x) => x.map)

beforeAll(async () => {
  await freshDatabase(DB)
  await freshDatabase(OTHER)
  await dropDatabase(MADE)
  await dropDatabase(`${MADE}_2`)
  await admin(DB, 'CREATE SCHEMA app', 'CREATE SCHEMA other')
  await admin(OTHER, 'CREATE SCHEMA app')
})
afterAll(async () => {
  await h.close()
  for (const d of [DB, OTHER, MADE, `${MADE}_2`]) await dropDatabase(d)
})

describe('kinds', () => {
  it('describes its kinds as plain data', () =>
    h.using(async (s) => {
      const kinds = ddl.kinds(s)
      expect(JSON.parse(JSON.stringify(kinds))).toEqual(kinds)
      expect(kinds.map((k) => k.kind)).toEqual([
        'database',
        'schema',
        'table',
        'view',
        'procedure',
        'function',
        'trigger',
        'index',
        'constraint',
        'sequence',
        'synonym',
        'type',
      ])
    }))
})

describe('databases and schemas', () => {
  const made = ref(1, ['database', MADE])
  it('creates, alters, renames and drops a database, alone and outside a transaction', () =>
    h.using(async (s) => {
      const change: DdlChange = {
        ref: made,
        before: null,
        after: {
          kind: 'database',
          values: { name: MADE, collation: 'Latin1_General_100_CS_AS', recoveryModel: 'SIMPLE' },
        },
      }
      expect(texts(await ddl.script(s, change))).toEqual([
        `CREATE DATABASE [${MADE}] COLLATE Latin1_General_100_CS_AS`,
        `ALTER DATABASE [${MADE}] SET RECOVERY SIMPLE`,
      ])
      expect(await scalar(`SELECT DB_ID(N'${MADE}')`)).toBeNull()
      await ddl.apply(s, change)
      const read = await ddl.properties(s, made)
      expect(read.values).toMatchObject({
        name: MADE,
        collation: 'Latin1_General_100_CS_AS',
        recoveryModel: 'SIMPLE',
        readOnly: 'false',
      })
      // nothing changed: nothing to run
      expect(await ddl.script(s, { ref: made, before: read, after: read })).toEqual([])
      expect(texts(await alter(s, made, { recoveryModel: 'FULL', name: `${MADE}_2` }))).toEqual([
        `ALTER DATABASE [${MADE}] MODIFY NAME = [${MADE}_2]`,
        `ALTER DATABASE [${MADE}_2] SET RECOVERY FULL`,
      ])
      const renamed = ref(1, ['database', `${MADE}_2`])
      expect((await ddl.list(s, { server: 1, path: [] }, 'database')).map((d) => d.label)).toContain(
        `${MADE}_2`,
      )
      // the application's own idle connections to it do not hold up the drop
      await h.using(async () => {}, inDatabase(`${MADE}_2`))
      await drop(s, renamed)
      expect(await scalar(`SELECT DB_ID(N'${MADE}_2')`)).toBeNull()
      expect(await failure(() => ddl.properties(s, renamed))).toMatch(/There is no database/)
    }, inDatabase('master')))

  it('refuses a database statement inside a transaction', async () => {
    const s = await h.dedicated(inDatabase('master'))
    try {
      await s.rows('BEGIN TRANSACTION')
      expect(
        await failure(() =>
          ddl.apply(s, { ref: made, before: null, after: { kind: 'database', values: { name: MADE } } }),
        ),
      ).toMatch(/cannot run inside a transaction/)
      await s.rows('ROLLBACK')
    } finally {
      s.release()
    }
  })

  it('creates a schema with its comment, changes it and drops it', () =>
    h.using(async (s) => {
      const r = at(['schema', 'made'])
      await create(s, r, 'schema', { name: 'made', comment: "it's new" })
      expect((await ddl.properties(s, r)).values).toMatchObject({
        name: 'made',
        owner: 'dbo',
        comment: "it's new",
      })
      expect(texts(await alter(s, r, { comment: 'changed' }))).toEqual([
        "EXEC sys.sp_updateextendedproperty @name = N'MS_Description', @value = N'changed', @level0type = N'SCHEMA', @level0name = N'made'",
      ])
      expect(texts(await alter(s, r, { comment: null }))[0]).toMatch(/sp_dropextendedproperty/)
      expect(await failure(() => alter(s, r, { name: 'renamed' }))).toMatch(/cannot rename a schema/)
      expect((await ddl.list(s, at(), 'schema')).map((x) => x.label)).toEqual(
        expect.arrayContaining(['app', 'dbo', 'made']),
      )
      await drop(s, r)
      expect(await scalar("SELECT SCHEMA_ID(N'made')")).toBeNull()
    }))

  it('needs a connection to the database of the object', () =>
    h.using(async (s) => {
      expect(await failure(() => ddl.properties(s, at(['schema', 'app'])))).toMatch(
        /needs a connection of its own/,
      )
    }, inDatabase(OTHER)))
})

describe('tables', () => {
  const t = inSchema('table', 'product')
  const column = (
    name: string,
    type: string | null,
    more: Record<string, Cell> = {},
  ): Record<string, Cell> => ({ name, type, ...more })

  it('creates a table with identity, computed, default, collation and key', () =>
    h.using(async (s) => {
      const values = {
        name: 'product',
        comment: 'What is sold',
        columns: list([
          column('id', 'int', { identity: 'true', seed: '100', increment: '10', primaryKey: 'true' }),
          column('code', 'varchar(10)', {
            notNull: 'true',
            collation: 'Latin1_General_100_CS_AS',
            comment: 'The code',
          }),
          column('price', 'decimal(9,2)', { notNull: 'true', default: '0', defaultName: 'DF_product_price' }),
          column('qty', 'int', { default: '(1)' }),
          column('total', null, { computed: 'price * qty', persisted: 'true' }),
          column('stamp', 'rowversion', { notNull: 'true' }),
        ]),
      }
      const script = texts(await ddl.script(s, { ref: t, before: null, after: { kind: 'table', values } }))
      expect(script[0]).toBe(
        [
          'CREATE TABLE [app].[product] (',
          '    [id] int IDENTITY(100,10) NOT NULL,',
          '    [code] varchar(10) COLLATE Latin1_General_100_CS_AS NOT NULL,',
          '    [price] decimal(9,2) NOT NULL CONSTRAINT [DF_product_price] DEFAULT (0),',
          '    [qty] int NULL DEFAULT (1),',
          '    [total] AS (price * qty) PERSISTED,',
          '    [stamp] rowversion NOT NULL,',
          '    CONSTRAINT [PK_product] PRIMARY KEY ([id])',
          ')',
        ].join('\n'),
      )
      expect(await scalar("SELECT OBJECT_ID(N'app.product')")).toBeNull()
      await create(s, t, 'table', values)
      await admin(DB, "INSERT app.product (code, price, qty) VALUES ('a', 2.5, 4), ('b', 1, NULL)")
      const read = await ddl.properties(s, t)
      expect(read.values).toMatchObject({ name: 'product', schema: 'app', comment: 'What is sold' })
      expect(
        columnsOf(read).map((c) => [
          c.name,
          c.type,
          c.notNull,
          c.primaryKey,
          c.default,
          c.identity,
          c.computed,
        ]),
      ).toEqual([
        ['id', 'int', 'true', 'true', null, 'true', null],
        ['code', 'varchar(10)', 'true', 'false', null, 'false', null],
        ['price', 'decimal(9,2)', 'true', 'false', '((0))', 'false', null],
        ['qty', 'int', 'false', 'false', '((1))', 'false', null],
        ['total', null, 'false', 'false', null, 'false', '([price]*[qty])'],
        ['stamp', 'rowversion', 'true', 'false', null, 'false', null],
      ])
      expect(columnsOf(read)[0]).toMatchObject({ seed: '100', increment: '10' })
      expect(columnsOf(read)[1]).toMatchObject({ collation: 'Latin1_General_100_CS_AS', comment: 'The code' })
      expect(columnsOf(read)[2]).toMatchObject({ defaultName: 'DF_product_price' })
      // what was read, sent back, changes nothing
      expect(await ddl.script(s, { ref: t, before: read, after: read })).toEqual([])
      expect(
        (await ddl.list(s, at(['schema', 'app']), 'table')).find((x) => x.label === 'product')?.summary,
      ).toMatchObject({
        rows: '2',
        comment: 'What is sold',
      })
    }))

  const withColumns = async (
    s: MssqlSession,
    change: (columns: Record<string, Cell>[]) => Record<string, Cell>[],
    more: Record<string, Cell> = {},
  ) => {
    const before = await ddl.properties(s, t)
    return ddl.apply(s, {
      ref: t,
      before,
      after: {
        kind: 'table',
        values: { ...before.values, ...more, columns: list(change(columnsOf(before))) },
      },
    })
  }
  const edit = (name: string, change: Record<string, Cell>) => (columns: Record<string, Cell>[]) =>
    columns.map((c) => (c.name === name ? { ...c, ...change } : c))

  it('drops a default by its name before it changes the type of its column, and puts it back', () =>
    h.using(async (s) => {
      await admin(
        DB,
        'CREATE INDEX ix_qty ON app.product (qty) INCLUDE (code)',
        'ALTER TABLE app.product ADD CONSTRAINT ck_qty CHECK (qty >= 0)',
      )
      const ran = texts(await withColumns(s, edit('qty', { type: 'bigint', notNull: 'false' })))
      const name = ran[2]?.match(/DROP CONSTRAINT \[(DF__[^\]]+)\]/)?.[1]
      expect(name).toBeDefined()
      expect(ran).toEqual([
        'DROP INDEX [ix_qty] ON [app].[product]',
        'ALTER TABLE [app].[product] DROP CONSTRAINT [ck_qty]',
        `ALTER TABLE [app].[product] DROP CONSTRAINT [${name}]`,
        // the computed column over it goes and comes back
        'ALTER TABLE [app].[product] DROP COLUMN [total]',
        'ALTER TABLE [app].[product] ALTER COLUMN [qty] bigint NULL',
        'ALTER TABLE [app].[product] ADD [total] AS ([price]*[qty]) PERSISTED',
        `ALTER TABLE [app].[product] ADD CONSTRAINT [${name}] DEFAULT ((1)) FOR [qty]`,
        'CREATE NONCLUSTERED INDEX [ix_qty] ON [app].[product] ([qty]) INCLUDE ([code])',
        'ALTER TABLE [app].[product] ADD CONSTRAINT [ck_qty] CHECK ([qty]>=(0))',
      ])
      expect(await scalar('SELECT CONVERT(nvarchar(10), SUM(qty)) FROM app.product')).toBe('4')
    }))

  it('changes a default, names it, and takes one away', () =>
    h.using(async (s) => {
      expect(texts(await withColumns(s, edit('price', { default: '9.99' })))).toEqual([
        'ALTER TABLE [app].[product] DROP CONSTRAINT [DF_product_price]',
        'ALTER TABLE [app].[product] ADD CONSTRAINT [DF_product_price] DEFAULT (9.99) FOR [price]',
      ])
      const ran = texts(await withColumns(s, edit('qty', { default: null, defaultName: null })))
      expect(ran).toHaveLength(1)
      expect(ran[0]).toMatch(/DROP CONSTRAINT \[DF__/)
      expect(texts(await withColumns(s, edit('qty', { default: '5' })))).toEqual([
        'ALTER TABLE [app].[product] ADD CONSTRAINT [DF_product_qty] DEFAULT (5) FOR [qty]',
      ])
    }))

  it('renames a column with sp_rename and keeps its data, comment and indexes', () =>
    h.using(async (s) => {
      expect(texts(await withColumns(s, edit('code', { name: 'sku' })))).toEqual([
        "EXEC sys.sp_rename @objname = N'[app].[product].[code]', @newname = N'sku', @objtype = N'COLUMN'",
      ])
      expect(await scalar('SELECT sku FROM app.product WHERE id = 100')).toBe('a')
      const read = columnsOf(await ddl.properties(s, t))
      expect(read[1]).toMatchObject({ name: 'sku', was: 'sku', comment: 'The code' })
    }))

  it('widens a column of the key around its primary key, and changes the key', () =>
    h.using(async (s) => {
      // sku joins the key
      expect(texts(await withColumns(s, edit('sku', { primaryKey: 'true' })))).toEqual([
        'ALTER TABLE [app].[product] DROP CONSTRAINT [PK_product]',
        'ALTER TABLE [app].[product] ADD CONSTRAINT [PK_product] PRIMARY KEY CLUSTERED ([id], [sku])',
      ])
      // an index on it stays through a widening; the key goes and comes back as it was
      expect(texts(await withColumns(s, edit('sku', { type: 'varchar(40)' })))).toEqual([
        'ALTER TABLE [app].[product] DROP CONSTRAINT [PK_product]',
        'ALTER TABLE [app].[product] ALTER COLUMN [sku] varchar(40) COLLATE Latin1_General_100_CS_AS NOT NULL',
        'ALTER TABLE [app].[product] ADD CONSTRAINT [PK_product] PRIMARY KEY CLUSTERED ([id], [sku])',
      ])
      expect(texts(await withColumns(s, edit('sku', { primaryKey: 'false' })))).toEqual([
        'ALTER TABLE [app].[product] DROP CONSTRAINT [PK_product]',
        'ALTER TABLE [app].[product] ADD CONSTRAINT [PK_product] PRIMARY KEY CLUSTERED ([id])',
      ])
    }))

  it('adds columns, drops one with what is on it, and changes whether a column takes NULL', () =>
    h.using(async (s) => {
      const ran = texts(
        await withColumns(s, (columns) => [
          ...columns
            .filter((c) => c.name !== 'qty' && c.name !== 'total')
            .map((c) => (c.name === 'sku' ? { ...c, notNull: 'false' } : c)),
          { name: 'added', type: 'nvarchar(20)', notNull: 'true', default: "N'x'", comment: 'New' },
          { name: 'half', type: null, computed: 'price / 2' },
        ]),
      )
      expect(ran).toEqual([
        'DROP INDEX [ix_qty] ON [app].[product]',
        'ALTER TABLE [app].[product] DROP CONSTRAINT [ck_qty]',
        'ALTER TABLE [app].[product] DROP CONSTRAINT [DF_product_qty]',
        'ALTER TABLE [app].[product] DROP COLUMN [total], [qty]',
        'ALTER TABLE [app].[product] ALTER COLUMN [sku] varchar(40) COLLATE Latin1_General_100_CS_AS NULL',
        "ALTER TABLE [app].[product] ADD [added] nvarchar(20) NOT NULL DEFAULT (N'x')",
        'ALTER TABLE [app].[product] ADD [half] AS (price / 2)',
        "EXEC sys.sp_addextendedproperty @name = N'MS_Description', @value = N'New', @level0type = N'SCHEMA', @level0name = N'app', @level1type = N'TABLE', @level1name = N'product', @level2type = N'COLUMN', @level2name = N'added'",
      ])
      expect(await scalar('SELECT added FROM app.product WHERE id = 100')).toBe('x')
    }))

  it('refuses what SQL Server cannot alter, and says what to do', () =>
    h.using(async (s) => {
      expect(await failure(() => withColumns(s, edit('price', { identity: 'true' })))).toMatch(
        /cannot add IDENTITY/,
      )
      expect(await failure(() => withColumns(s, edit('id', { seed: '5' })))).toMatch(/seed and increment/)
      expect(await failure(() => withColumns(s, edit('price', { computed: '1', type: null })))).toMatch(
        /computed column/,
      )
      expect(await failure(() => withColumns(s, edit('stamp', { type: 'int' })))).toMatch(/rowversion/)
    }))

  it('runs a change in one transaction: a statement that fails leaves nothing behind', () =>
    h.using(async (s) => {
      await admin(DB, 'UPDATE app.product SET sku = NULL WHERE id = 110')
      // the column is renamed first, then NOT NULL fails on the row without a value
      expect(
        await failure(() => withColumns(s, edit('sku', { name: 'code2', notNull: 'true' }))),
      ).not.toBeNull()
      expect(columnsOf(await ddl.properties(s, t)).map((c) => c.name)).toContain('sku')
      expect(s.conn.inTransaction).toBe(false)
    }))

  it('renames a table, moves it to another schema and changes its comment', () =>
    h.using(async (s) => {
      expect(texts(await alter(s, t, { name: 'item', schema: 'other', comment: null }))).toEqual([
        "EXEC sys.sp_dropextendedproperty @name = N'MS_Description', @level0type = N'SCHEMA', @level0name = N'app', @level1type = N'TABLE', @level1name = N'product'",
        "EXEC sys.sp_rename @objname = N'[app].[product]', @newname = N'item'",
        'ALTER SCHEMA [other] TRANSFER [app].[item]',
      ])
      const moved = inSchema('table', 'item', 'other')
      expect((await ddl.properties(s, moved)).values).toMatchObject({
        name: 'item',
        schema: 'other',
        comment: null,
      })
      expect(texts(await drop(s, moved))).toEqual(['DROP TABLE [other].[item]'])
      expect(await failure(() => ddl.properties(s, moved))).toMatch(/There is no table/)
    }))
})

describe('indexes and constraints', () => {
  beforeAll(async () => {
    await admin(
      DB,
      'CREATE TABLE app.parent (id int NOT NULL CONSTRAINT pk_parent PRIMARY KEY, code varchar(10) NOT NULL)',
      'CREATE TABLE app.child (id int NOT NULL, parent_id int NULL, qty int NULL, note nvarchar(50) NULL)',
      "INSERT app.parent VALUES (1, 'a'), (2, 'b')",
      "INSERT app.child VALUES (1, 1, 5, N'x'), (2, 2, 7, NULL)",
    )
  })

  it('creates, redefines, disables, renames and drops an index', () =>
    h.using(async (s) => {
      const r = onTable('child', 'index', 'ix_child')
      const values = {
        name: 'ix_child',
        unique: 'true',
        type: 'NONCLUSTERED',
        columns: '[parent_id], [qty] DESC',
        include: 'note',
        where: '[qty] IS NOT NULL',
        comment: 'Finds',
      }
      expect(texts(await create(s, r, 'index', values))).toEqual([
        'CREATE UNIQUE NONCLUSTERED INDEX [ix_child] ON [app].[child] ([parent_id], [qty] DESC) INCLUDE ([note]) WHERE [qty] IS NOT NULL',
        expect.stringMatching(/sp_addextendedproperty .*@level2type = N'INDEX', @level2name = N'ix_child'/),
      ])
      const read = await ddl.properties(s, r)
      expect(read.values).toMatchObject({
        unique: 'true',
        type: 'NONCLUSTERED',
        columns: '[parent_id], [qty] DESC',
        include: '[note]',
        where: '([qty] IS NOT NULL)',
        disabled: 'false',
        comment: 'Finds',
      })
      expect(await ddl.script(s, { ref: r, before: read, after: read })).toEqual([])
      // the parts of the key, and back
      const parts = await ddl.takeApart?.(s, 'index', 'columns', '[parent_id], [qty] DESC')
      expect(parts).toMatchObject({
        columns: [
          { expression: 'parent_id', descending: false },
          { expression: 'qty', descending: true },
        ],
      })
      expect(await ddl.putTogether?.(s, 'index', 'columns', parts as NonNullable<typeof parts>)).toBe(
        '[parent_id], [qty] DESC',
      )
      expect(
        texts(await alter(s, r, { columns: '[qty]', include: null, where: null, unique: 'false' })),
      ).toEqual(['CREATE NONCLUSTERED INDEX [ix_child] ON [app].[child] ([qty]) WITH (DROP_EXISTING = ON)'])
      expect(texts(await alter(s, r, { disabled: 'true' }))).toEqual([
        'ALTER INDEX [ix_child] ON [app].[child] DISABLE',
      ])
      expect((await ddl.list(s, inSchema('table', 'child'), 'index'))[0]?.features).toEqual(['disabled'])
      expect(texts(await alter(s, r, { disabled: 'false' }))).toEqual([
        'ALTER INDEX [ix_child] ON [app].[child] REBUILD',
      ])
      expect(texts(await alter(s, r, { type: 'CLUSTERED', name: 'cx_child' }))).toEqual([
        "EXEC sys.sp_rename @objname = N'[app].[child].[ix_child]', @newname = N'cx_child', @objtype = N'INDEX'",
        'DROP INDEX [cx_child] ON [app].[child]',
        'CREATE CLUSTERED INDEX [cx_child] ON [app].[child] ([qty])',
      ])
      const renamed = onTable('child', 'index', 'cx_child')
      expect(texts(await ddl.definition(s, renamed))[0]).toBe(
        'CREATE CLUSTERED INDEX [cx_child] ON [app].[child] ([qty])',
      )
      expect(texts(await drop(s, renamed))).toEqual(['DROP INDEX [cx_child] ON [app].[child]'])
    }))

  it('adds every kind of constraint, switches one off, redefines and drops it', () =>
    h.using(async (s) => {
      const c = (name: string) => onTable('child', 'constraint', name)
      await create(s, c('pk_child'), 'constraint', {
        name: 'pk_child',
        definition: 'PRIMARY KEY NONCLUSTERED (id)',
      })
      await create(s, c('uq_child'), 'constraint', {
        name: 'uq_child',
        definition: 'UNIQUE (parent_id, qty)',
      })
      await create(s, c('ck_child'), 'constraint', {
        name: 'ck_child',
        definition: 'CHECK (qty > 0)',
        comment: 'Positive',
      })
      await create(s, c('df_child_qty'), 'constraint', {
        name: 'df_child_qty',
        definition: 'DEFAULT (1) FOR qty',
      })
      expect(
        texts(
          await create(
            s,
            c('fk_child'),
            'constraint',
            {
              name: 'fk_child',
              definition: 'FOREIGN KEY (parent_id) REFERENCES app.parent (id) ON DELETE SET NULL',
              enabled: 'false',
            },
            { noCheck: 'true' },
          ),
        ),
      ).toEqual([
        'ALTER TABLE [app].[child] WITH NOCHECK ADD CONSTRAINT [fk_child] FOREIGN KEY (parent_id) REFERENCES app.parent (id) ON DELETE SET NULL',
        'ALTER TABLE [app].[child] NOCHECK CONSTRAINT [fk_child]',
      ])
      const listed = await ddl.list(s, inSchema('table', 'child'), 'constraint')
      expect(listed.map((x) => [x.label, x.summary.type, x.summary.definition, x.summary.enabled])).toEqual([
        ['pk_child', 'PRIMARY KEY', 'PRIMARY KEY NONCLUSTERED ([id])', null],
        ['uq_child', 'UNIQUE', 'UNIQUE NONCLUSTERED ([parent_id], [qty])', null],
        [
          'fk_child',
          'FOREIGN KEY',
          'FOREIGN KEY ([parent_id]) REFERENCES [app].[parent] ([id]) ON DELETE SET NULL',
          'false',
        ],
        ['ck_child', 'CHECK', 'CHECK ([qty]>(0))', 'true'],
        ['df_child_qty', 'DEFAULT', 'DEFAULT ((1)) FOR [qty]', null],
      ])
      expect(listed.find((x) => x.label === 'fk_child')?.features).toEqual(['disabled'])
      // each reads back as what it was made from: nothing to change
      for (const x of listed) {
        const read = await ddl.properties(s, x.ref)
        expect(await ddl.script(s, { ref: x.ref, before: read, after: read }), x.label).toEqual([])
        expect(texts(await ddl.definition(s, x.ref))[0]).toContain(`ADD CONSTRAINT [${x.label}]`)
      }
      // the parts of a foreign key, and back
      const text = 'FOREIGN KEY ([parent_id]) REFERENCES [app].[parent] ([id]) ON DELETE SET NULL'
      const parts = await ddl.takeApart?.(s, 'constraint', 'definition', text)
      expect(parts).toMatchObject({
        type: 'foreign',
        columns: ['parent_id'],
        refSchema: 'app',
        refTable: 'parent',
        refColumns: ['id'],
        onDelete: 'null',
        onUpdate: 'none',
      })
      expect(await ddl.putTogether?.(s, 'constraint', 'definition', parts as NonNullable<typeof parts>)).toBe(
        text,
      )
      expect(texts(await alter(s, c('fk_child'), { enabled: 'true' }))).toEqual([
        'ALTER TABLE [app].[child] WITH CHECK CHECK CONSTRAINT [fk_child]',
      ])
      expect(
        texts(await alter(s, c('ck_child'), { definition: 'CHECK (qty >= 0)', name: 'ck_child_qty' })),
      ).toEqual([
        'ALTER TABLE [app].[child] DROP CONSTRAINT [ck_child]',
        'ALTER TABLE [app].[child] ADD CONSTRAINT [ck_child_qty] CHECK (qty >= 0)',
        expect.stringMatching(/sp_addextendedproperty .*N'Positive'.*@level2name = N'ck_child_qty'/),
      ])
      expect(texts(await alter(s, c('uq_child'), { name: 'uq_child_2' }))).toEqual([
        "EXEC sys.sp_rename @objname = N'[app].[uq_child]', @newname = N'uq_child_2', @objtype = N'OBJECT'",
      ])
      expect(texts(await drop(s, c('df_child_qty')))).toEqual([
        'ALTER TABLE [app].[child] DROP CONSTRAINT [df_child_qty]',
      ])
    }))

  it('alters a column nothing is bound to alone, and renames one around the check that names it', () =>
    h.using(async (s) => {
      const t = inSchema('table', 'child')
      const before = await ddl.properties(s, t)
      const columns = columnsOf(before).map((c) => (c.name === 'note' ? { ...c, type: 'nvarchar(10)' } : c))
      // a column nothing is bound to is simply altered
      expect(
        texts(
          await ddl.apply(s, {
            ref: t,
            before,
            after: { kind: 'table', values: { ...before.values, columns: list(columns) } },
          }),
        ),
      ).toEqual(['ALTER TABLE [app].[child] ALTER COLUMN [note] nvarchar(10) NULL'])
      const now = await ddl.properties(s, t)
      const renamed = columnsOf(now).map((c) => (c.name === 'qty' ? { ...c, name: 'quantity' } : c))
      expect(
        texts(
          await ddl.apply(s, {
            ref: t,
            before: now,
            after: { kind: 'table', values: { ...now.values, columns: list(renamed) } },
          }),
        ),
      ).toEqual([
        'ALTER TABLE [app].[child] DROP CONSTRAINT [ck_child_qty]',
        "EXEC sys.sp_rename @objname = N'[app].[child].[qty]', @newname = N'quantity', @objtype = N'COLUMN'",
        'ALTER TABLE [app].[child] ADD CONSTRAINT [ck_child_qty] CHECK ([quantity]>=(0))',
        // and its comment with it
        expect.stringMatching(/sp_addextendedproperty .*N'Positive'.*@level2name = N'ck_child_qty'/),
      ])
      expect((await ddl.properties(s, onTable('child', 'constraint', 'uq_child_2'))).values.definition).toBe(
        'UNIQUE NONCLUSTERED ([parent_id], [quantity])',
      )
    }))

  it('makes and removes a reference the way a diagram asks', () =>
    h.using(async (s) => {
      expect(ddl.relationRules?.(s)).toEqual(['NO ACTION', 'CASCADE', 'SET NULL', 'SET DEFAULT'])
      await admin(DB, 'CREATE TABLE app.grandchild (id int NOT NULL PRIMARY KEY, child_id int NULL)')
      const source = inSchema('table', 'grandchild')
      const change = await ddl.relationChange?.(s, {
        action: 'add',
        source,
        fields: ['child_id'],
        target: inSchema('table', 'child'),
        targetFields: ['id'],
        onDelete: 'CASCADE',
        onUpdate: 'NO ACTION',
      })
      expect(texts(await ddl.apply(s, change as DdlChange))).toEqual([
        'ALTER TABLE [app].[grandchild] ADD CONSTRAINT [FK_grandchild_child_child_id] FOREIGN KEY ([child_id]) REFERENCES [app].[child] ([id]) ON DELETE CASCADE',
      ])
      expect(
        await failure(async () =>
          ddl.relationChange?.(s, {
            action: 'add',
            source,
            fields: ['child_id'],
            target: inSchema('table', 'child'),
            targetFields: ['id'],
            onDelete: 'RESTRICT',
          }),
        ),
      ).toMatch(/not a referential action/)
      const gone = await ddl.relationChange?.(s, {
        action: 'drop',
        source,
        name: 'FK_grandchild_child_child_id',
      })
      expect(texts(await ddl.apply(s, gone as DdlChange))).toEqual([
        'ALTER TABLE [app].[grandchild] DROP CONSTRAINT [FK_grandchild_child_child_id]',
      ])
      // what depends on a table, and what it needs
      await admin(
        DB,
        'ALTER TABLE app.grandchild ADD CONSTRAINT fk_g FOREIGN KEY (child_id) REFERENCES app.child (id)',
        'CREATE VIEW app.children AS SELECT id FROM app.child',
      )
      const deps = await ddl.dependencies?.(s, inSchema('table', 'child'))
      expect(deps?.dependsOn.map((r) => r.path[2])).toEqual([{ kind: 'table', name: 'parent' }])
      expect(deps?.dependents.map((r) => r.path[2])).toEqual([
        { kind: 'view', name: 'children' },
        { kind: 'table', name: 'grandchild' },
      ])
    }))
})

describe('views, routines and triggers', () => {
  it('creates a view from its statement under the name of the form, alters, renames and moves it', () =>
    h.using(async (s) => {
      const r = inSchema('view', 'totals')
      // the name in the text is whatever the template said: the form's name is the one used
      expect(
        texts(
          await create(s, r, 'view', {
            name: 'totals',
            definition: 'CREATE VIEW view_name AS\nSELECT 1 AS n',
            comment: 'Sums',
          }),
        )[0],
      ).toBe('CREATE VIEW [app].[totals] AS\nSELECT 1 AS n')
      const read = await ddl.properties(s, r)
      expect(read.values).toMatchObject({ name: 'totals', schema: 'app', comment: 'Sums' })
      expect(await ddl.script(s, { ref: r, before: read, after: read })).toEqual([])
      expect(
        texts(await alter(s, r, { definition: 'CREATE VIEW [app].[totals] AS\nSELECT 2 AS n' })),
      ).toEqual(['ALTER VIEW [app].[totals] AS\nSELECT 2 AS n'])
      // sp_rename leaves the stored text naming the old view: the ALTER that follows corrects it
      expect(texts(await alter(s, r, { name: 'sums', schema: 'other' }))).toEqual([
        "EXEC sys.sp_rename @objname = N'[app].[totals]', @newname = N'sums', @objtype = N'OBJECT'",
        'ALTER SCHEMA [other] TRANSFER [app].[sums]',
        'ALTER VIEW [other].[sums] AS\nSELECT 2 AS n',
      ])
      const moved = inSchema('view', 'sums', 'other')
      expect((await ddl.properties(s, moved)).values.definition).toBe(
        'CREATE VIEW [other].[sums] AS\nSELECT 2 AS n',
      )
      expect(await scalar('SELECT CONVERT(nvarchar(10), n) FROM other.sums')).toBe('2')
      expect(
        await failure(() =>
          create(s, inSchema('view', 'bad'), 'view', {
            name: 'bad',
            definition: 'CREATE PROCEDURE x AS SELECT 1',
          }),
        ),
      ).toMatch(/starts with CREATE VIEW/)
      expect(texts(await drop(s, moved))).toEqual(['DROP VIEW [other].[sums]'])
    }))

  it('creates a procedure, reads its parameters and writes its call with output values', () =>
    h.using(async (s) => {
      const r = inSchema('procedure', 'add_up')
      await create(s, r, 'procedure', {
        name: 'add_up',
        definition:
          "CREATE PROCEDURE p @a int, @b int = 10, @note nvarchar(20) = N'none', @sum int OUTPUT, @raw varbinary(4) = NULL\nAS\nBEGIN\n  SET NOCOUNT ON;\n  SET @sum = @a + @b;\n  SELECT @note AS note, @raw AS raw;\n  RETURN 7;\nEND",
      })
      const facts = await ddl.facts?.(s, r)
      expect(facts?.values).toMatchObject({
        routineKind: 'procedure',
        name: 'add_up',
        arguments: '@a int, @b int, @note nvarchar(20), @sum int OUTPUT, @raw varbinary(4)',
        returns: null,
        language: 'T-SQL',
      })
      expect(
        (facts?.values.args as { list: { map: Record<string, Cell> }[] }).list.map((x) => [
          x.map.name,
          x.map.mode,
          x.map.type,
          x.map.hasDefault,
        ]),
      ).toEqual([
        ['@a', 'i', 'int', 'false'],
        ['@b', 'i', 'int', 'true'],
        ['@note', 'i', 'nvarchar(20)', 'true'],
        ['@sum', 'b', 'int', 'true'],
        ['@raw', 'i', 'varbinary(4)', 'true'],
      ])
      const call = await ddl.statement?.(s, r, 'invoke', [
        { value: '5' },
        { default: true },
        { value: "it's" },
        { default: true },
        { value: '0x0A0B' },
      ])
      expect(call?.[0]?.text).toBe(
        [
          'DECLARE @return_value int, @sum int;',
          "EXEC @return_value = [app].[add_up] @a = N'5', @note = N'it''s', @sum = @sum OUTPUT, @raw = 0x0A0B;",
          'SELECT @return_value AS [Return value], @sum AS [@sum];',
        ].join('\n'),
      )
      // the call runs as written: the procedure's own result, then the return value and the output
      const items: unknown[] = []
      for await (const item of s.execute({ language: MSSQL_TSQL, text: call?.[0]?.text ?? '' }))
        items.push(item)
      const rows = (items as { kind: string; rows?: Cell[][] }[])
        .filter((i) => i.kind === 'rows')
        .flatMap((i) => i.rows ?? [])
      expect(rows[0]?.[0]).toBe("it's")
      expect(rows[1]).toEqual(['7', '15'])
      expect(await failure(async () => ddl.statement?.(s, r, 'invoke', []))).toMatch(/@a has no default/)
      await alter(s, r, { name: 'add_all' })
      expect((await ddl.properties(s, inSchema('procedure', 'add_all'))).values.definition).toMatch(
        /^CREATE PROCEDURE \[app\]\.\[add_all\] @a int/,
      )
      await drop(s, inSchema('procedure', 'add_all'))
    }))

  it('creates functions and writes their calls', () =>
    h.using(async (s) => {
      const scalarFn = inSchema('function', 'twice')
      await create(s, scalarFn, 'function', {
        name: 'twice',
        definition:
          'CREATE FUNCTION f (@n int, @by int = 2)\nRETURNS int\nAS\nBEGIN\n  RETURN @n * @by;\nEND',
      })
      expect((await ddl.facts?.(s, scalarFn))?.values).toMatchObject({
        routineKind: 'function',
        returns: 'int',
        returnsSet: 'false',
      })
      const call = await ddl.statement?.(s, scalarFn, 'invoke', [{ value: '21' }, { default: true }])
      expect(call?.[0]?.text).toBe("SELECT [app].[twice](N'21', DEFAULT) AS [Result];")
      expect((await s.rows(call?.[0]?.text ?? ''))[0]?.[0]).toBe('42')
      const table = inSchema('function', 'numbers')
      await create(s, table, 'function', {
        name: 'numbers',
        definition:
          'CREATE FUNCTION f (@n int)\nRETURNS TABLE\nAS\nRETURN (SELECT @n AS n UNION ALL SELECT @n + 1)',
      })
      const facts = (await ddl.facts?.(s, table))?.values
      expect(facts).toMatchObject({ returns: 'TABLE', returnsSet: 'true' })
      expect(
        (facts?.args as { list: { map: Record<string, Cell> }[] }).list.map((x) => [x.map.name, x.map.mode]),
      ).toEqual([
        ['@n', 'i'],
        ['n', 't'],
      ])
      const select = await ddl.statement?.(s, table, 'invoke', [{ value: '3' }])
      expect(select?.[0]?.text).toBe("SELECT * FROM [app].[numbers](N'3');")
      expect((await s.rows(select?.[0]?.text ?? '')).map((r) => r[0])).toEqual(['3', '4'])
      expect((await ddl.list(s, at(['schema', 'app']), 'function')).map((x) => x.label)).toEqual([
        'numbers',
        'twice',
      ])
      await drop(s, scalarFn)
      await drop(s, table)
    }))

  it('creates a trigger on its table, switches it off, renames and drops it', () =>
    h.using(async (s) => {
      const r = onTable('parent', 'trigger', 'parent_audit')
      expect(
        texts(
          await create(s, r, 'trigger', {
            name: 'parent_audit',
            definition: 'CREATE TRIGGER t ON some_table\nAFTER INSERT\nAS\nBEGIN\n  SET NOCOUNT ON;\nEND',
            enabled: 'false',
          }),
        ),
      ).toEqual([
        'CREATE TRIGGER [app].[parent_audit] ON [app].[parent]\nAFTER INSERT\nAS\nBEGIN\n  SET NOCOUNT ON;\nEND',
        'DISABLE TRIGGER [app].[parent_audit] ON [app].[parent]',
      ])
      const listed = await ddl.list(s, inSchema('table', 'parent'), 'trigger')
      expect(listed.map((x) => [x.label, x.features, x.ref.path.length])).toEqual([
        ['parent_audit', ['disabled'], 4],
      ])
      // the tree addresses a trigger below its schema
      const flat = inSchema('trigger', 'parent_audit')
      expect((await ddl.properties(s, flat)).values).toMatchObject({ name: 'parent_audit', enabled: 'false' })
      expect(texts(await alter(s, flat, { enabled: 'true', name: 'parent_log' }))).toEqual([
        "EXEC sys.sp_rename @objname = N'[app].[parent_audit]', @newname = N'parent_log', @objtype = N'OBJECT'",
        'ALTER TRIGGER [app].[parent_log] ON [app].[parent]\nAFTER INSERT\nAS\nBEGIN\n  SET NOCOUNT ON;\nEND',
        'ENABLE TRIGGER [app].[parent_log] ON [app].[parent]',
      ])
      expect(texts(await ddl.definition(s, onTable('parent', 'trigger', 'parent_log')))[0]).toContain(
        'CREATE TRIGGER [app].[parent_log]',
      )
      expect(texts(await drop(s, onTable('parent', 'trigger', 'parent_log')))).toEqual([
        'DROP TRIGGER [app].[parent_log]',
      ])
    }))
})

describe('sequences, synonyms and types', () => {
  it('creates, alters, restarts, renames and drops a sequence', () =>
    h.using(async (s) => {
      const r = inSchema('sequence', 'ticket')
      expect(
        texts(
          await create(s, r, 'sequence', {
            name: 'ticket',
            dataType: 'int',
            start: '10',
            increment: '5',
            min: '0',
            max: '1000',
            cycle: 'true',
            cache: '0',
            comment: 'Tickets',
          }),
        )[0],
      ).toBe(
        'CREATE SEQUENCE [app].[ticket] AS int START WITH 10 INCREMENT BY 5 MINVALUE 0 MAXVALUE 1000 CYCLE NO CACHE',
      )
      const read = await ddl.properties(s, r)
      expect(read.values).toMatchObject({
        dataType: 'int',
        start: '10',
        increment: '5',
        min: '0',
        max: '1000',
        cycle: 'true',
        cache: '0',
        comment: 'Tickets',
        owner: 'dbo',
      })
      expect(await ddl.script(s, { ref: r, before: read, after: read })).toEqual([])
      expect(await scalar('SELECT CONVERT(nvarchar(10), NEXT VALUE FOR app.ticket)')).toBe('10')
      expect((await ddl.properties(s, r)).values.lastValue).toBe('10')
      expect(
        texts(await alter(s, r, { increment: '1', cycle: 'false', restart: '500', name: 'tickets' })),
      ).toEqual([
        'ALTER SEQUENCE [app].[ticket] RESTART WITH 500 INCREMENT BY 1 NO CYCLE',
        "EXEC sys.sp_rename @objname = N'[app].[ticket]', @newname = N'tickets', @objtype = N'OBJECT'",
      ])
      const renamed = inSchema('sequence', 'tickets')
      expect(await scalar('SELECT CONVERT(nvarchar(10), NEXT VALUE FOR app.tickets)')).toBe('500')
      expect(await failure(() => alter(s, renamed, { dataType: 'bigint' }))).toMatch(/set when it is made/)
      expect(texts(await ddl.definition(s, renamed))[0]).toMatch(
        /^CREATE SEQUENCE \[app\]\.\[tickets\] AS int START WITH 500 INCREMENT BY 1 MINVALUE 0 MAXVALUE 1000 NO CACHE$/,
      )
      expect((await ddl.list(s, at(['schema', 'app']), 'sequence')).map((x) => x.label)).toEqual(['tickets'])
      // the tree and the search list it
      const nodes = await h.engine.catalog.children(s, at(['schema', 'app']), {
        pos: 0,
        limit: 100,
        kinds: ['sequence'],
      })
      expect(nodes.map((n) => [n.kind, n.label])).toEqual([['sequence', 'tickets']])
      expect(texts(await drop(s, renamed))).toEqual(['DROP SEQUENCE [app].[tickets]'])
    }))

  it('creates a synonym, points it elsewhere and drops it', () =>
    h.using(async (s) => {
      const r = inSchema('synonym', 'folks')
      await create(s, r, 'synonym', { name: 'folks', target: 'app.parent', comment: 'People' })
      expect((await ddl.properties(s, r)).values).toMatchObject({
        target: '[app].[parent]',
        comment: 'People',
      })
      expect(texts(await alter(s, r, { target: '[app].[child]' }))).toEqual([
        'DROP SYNONYM [app].[folks]',
        'CREATE SYNONYM [app].[folks] FOR [app].[child]',
        expect.stringMatching(/sp_addextendedproperty .*N'People'/),
      ])
      expect(await failure(() => alter(s, r, { target: 'a b c' }))).toMatch(/A synonym stands for/)
      await drop(s, r)
    }))

  it('creates an alias type and a table type, and says that neither is altered', () =>
    h.using(async (s) => {
      const alias = inSchema('type', 'phone')
      expect(
        texts(
          await create(s, alias, 'type', {
            name: 'phone',
            variety: 'alias',
            baseType: 'varchar(20)',
            notNull: 'true',
          }),
        ),
      ).toEqual(['CREATE TYPE [app].[phone] FROM varchar(20) NOT NULL'])
      expect((await ddl.properties(s, alias)).values).toMatchObject({
        variety: 'alias',
        baseType: 'varchar(20)',
        notNull: 'true',
      })
      expect((await ddl.facts?.(s, alias))?.values).toMatchObject({
        typeKind: 'alias',
        base: 'varchar(20)',
        notNull: 'true',
      })
      expect(await failure(() => alter(s, alias, { baseType: 'varchar(30)' }))).toMatch(
        /does not alter a type/,
      )
      expect(texts(await alter(s, alias, { name: 'telephone' }))).toEqual([
        "EXEC sys.sp_rename @objname = N'[app].[phone]', @newname = N'telephone', @objtype = N'USERDATATYPE'",
      ])
      await drop(s, inSchema('type', 'telephone'))
      const table = inSchema('type', 'id_list')
      await create(s, table, 'type', {
        name: 'id_list',
        variety: 'table',
        columns: 'id int NOT NULL PRIMARY KEY,\nlabel nvarchar(10) NULL',
      })
      expect((await ddl.properties(s, table)).values).toMatchObject({
        variety: 'table',
        columns: '[id] int NOT NULL PRIMARY KEY,\n[label] nvarchar(10) NULL',
      })
      expect(
        (
          (await ddl.facts?.(s, table))?.values.attributes as { list: { map: Record<string, Cell> }[] }
        ).list.map((x) => [x.map.name, x.map.type]),
      ).toEqual([
        ['id', 'int NOT NULL PRIMARY KEY'],
        ['label', 'nvarchar(10) NULL'],
      ])
      await drop(s, table)
    }))
})

describe('copies of a table', () => {
  beforeAll(async () => {
    await admin(
      DB,
      `CREATE TABLE app.source (
         id int IDENTITY(1,1) NOT NULL CONSTRAINT pk_source PRIMARY KEY,
         code varchar(10) COLLATE Latin1_General_100_CS_AS NOT NULL CONSTRAINT uq_source_code UNIQUE,
         qty int NOT NULL CONSTRAINT df_source_qty DEFAULT (1),
         made datetime2(3) NOT NULL DEFAULT (SYSUTCDATETIME()),
         twice AS (qty * 2) PERSISTED,
         stamp rowversion,
         boss int NULL CONSTRAINT fk_source_boss REFERENCES app.source (id),
         parent_id int NULL CONSTRAINT fk_source_parent REFERENCES app.parent (id),
         CONSTRAINT ck_source_qty CHECK (qty >= 0)
       )`,
      'CREATE INDEX ix_source_qty ON app.source (qty DESC) INCLUDE (code) WHERE qty > 0',
      "EXEC sys.sp_addextendedproperty @name = N'MS_Description', @value = N'The source', @level0type = N'SCHEMA', @level0name = N'app', @level1type = N'TABLE', @level1name = N'source'",
      "EXEC sys.sp_addextendedproperty @name = N'MS_Description', @value = N'How many', @level0type = N'SCHEMA', @level0name = N'app', @level1type = N'TABLE', @level1name = N'source', @level2type = N'COLUMN', @level2name = N'qty'",
      'CREATE TRIGGER app.source_touch ON app.source AFTER UPDATE AS BEGIN SET NOCOUNT ON END',
      "INSERT app.source (code, qty, boss, parent_id) VALUES ('a', 3, NULL, 1), ('b', 0, 1, 2)",
      'DELETE app.source WHERE id = 1 AND 1 = 0',
    )
  })
  const source = inSchema('table', 'source')

  it('copies the structure and the records under another name of the same schema', () =>
    h.using(async (s) => {
      const target = inSchema('table', 'source_copy')
      expect((await ddl.copyOptions?.(s, source))?.map((o) => o.name)).toEqual([
        'dropTarget',
        'foreignKeys',
        'triggers',
      ])
      const ran = texts(
        (await ddl.copy?.(s, {
          source,
          target,
          content: 'structure_and_data',
          options: { triggers: 'true' },
        })) ?? [],
      )
      expect(ran[0]).toBe(
        [
          'CREATE TABLE [app].[source_copy] (',
          '    [id] int IDENTITY(1,1) NOT NULL,',
          '    [code] varchar(10) COLLATE Latin1_General_100_CS_AS NOT NULL,',
          '    [qty] int NOT NULL CONSTRAINT [df_source_copy_qty] DEFAULT ((1)),',
          '    [made] datetime2(3) NOT NULL DEFAULT (sysutcdatetime()),',
          '    [twice] AS ([qty]*(2)) PERSISTED,',
          '    [stamp] rowversion NOT NULL,',
          '    [boss] int NULL,',
          '    [parent_id] int NULL,',
          '    CONSTRAINT [pk_source_copy] PRIMARY KEY CLUSTERED ([id]),',
          '    CONSTRAINT [uq_source_copy_code] UNIQUE NONCLUSTERED ([code]),',
          '    CONSTRAINT [ck_source_copy_qty] CHECK ([qty]>=(0))',
          ')',
        ].join('\n'),
      )
      expect(ran.slice(1)).toEqual([
        'CREATE NONCLUSTERED INDEX [ix_source_qty] ON [app].[source_copy] ([qty] DESC) INCLUDE ([code]) WHERE ([qty]>(0))',
        expect.stringMatching(/sp_addextendedproperty .*N'The source'.*@level1name = N'source_copy'$/),
        expect.stringMatching(/sp_addextendedproperty .*N'How many'.*@level2name = N'qty'$/),
        'SET IDENTITY_INSERT [app].[source_copy] ON;\nINSERT INTO [app].[source_copy] ([id], [code], [qty], [made], [boss], [parent_id])\nSELECT [id], [code], [qty], [made], [boss], [parent_id] FROM [app].[source];\nSET IDENTITY_INSERT [app].[source_copy] OFF;',
        // a reference of the table to itself points to the copy
        'ALTER TABLE [app].[source_copy] ADD CONSTRAINT [fk_source_copy_boss] FOREIGN KEY ([boss]) REFERENCES [app].[source_copy] ([id])',
        'ALTER TABLE [app].[source_copy] ADD CONSTRAINT [fk_source_copy_parent] FOREIGN KEY ([parent_id]) REFERENCES [app].[parent] ([id])',
        'CREATE TRIGGER [app].[source_copy_touch] ON [app].[source_copy] AFTER UPDATE AS BEGIN SET NOCOUNT ON END',
      ])
      expect(
        await adminRows(
          DB,
          'SELECT CONVERT(nvarchar(10), id), code, CONVERT(nvarchar(10), twice) FROM app.source_copy ORDER BY id',
        ),
      ).toEqual([
        ['1', 'a', '6'],
        ['2', 'b', '0'],
      ])
      // the copy numbers on from where the records end
      await admin(DB, "INSERT app.source_copy (code) VALUES ('c')")
      expect(await scalar("SELECT CONVERT(nvarchar(10), id) FROM app.source_copy WHERE code = 'c'")).toBe('3')
      // a name that is taken is refused; with the switch the table in the way goes first
      expect(
        await failure(async () => ddl.copy?.(s, { source, target, content: 'structure' })),
      ).not.toBeNull()
      await ddl.copy?.(s, {
        source,
        target,
        content: 'structure',
        options: { dropTarget: 'true', foreignKeys: 'false' },
      })
      expect(await scalar('SELECT CONVERT(nvarchar(10), COUNT(*)) FROM app.source_copy')).toBe('0')
      expect(
        await scalar(
          "SELECT CONVERT(nvarchar(10), COUNT(*)) FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(N'app.source_copy')",
        ),
      ).toBe('0')
      expect(
        await failure(async () => ddl.copy?.(s, { source, target: source, content: 'structure' })),
      ).toMatch(/under another name/)
    }))

  it('copies into another schema under the same names, and the records alone into a table that is there', () =>
    h.using(async (s) => {
      const target = inSchema('table', 'source', 'other')
      const ran = texts((await ddl.copy?.(s, { source, target, content: 'structure' })) ?? [])
      expect(ran[0]).toContain('CONSTRAINT [pk_source] PRIMARY KEY CLUSTERED ([id])')
      expect(ran).toContain(
        'ALTER TABLE [other].[source] ADD CONSTRAINT [fk_source_boss] FOREIGN KEY ([boss]) REFERENCES [other].[source] ([id])',
      )
      await ddl.copy?.(s, { source, target, content: 'data' })
      expect(await scalar('SELECT CONVERT(nvarchar(10), COUNT(*)) FROM other.source')).toBe('2')
      expect(
        await failure(async () =>
          ddl.copy?.(s, { source, target: inSchema('table', 'nowhere', 'other'), content: 'data' }),
        ),
      ).toMatch(/There is no table/)
    }))

  it('copies into another database of the server', () =>
    h.using(async (s) => {
      const target = ref(1, ['database', OTHER], ['schema', 'app'], ['table', 'source'])
      const ran = texts(
        (await ddl.copy?.(s, {
          source,
          target,
          content: 'structure_and_data',
          options: { triggers: 'true' },
        })) ?? [],
      )
      expect(ran[0]).toMatch(new RegExp(`^CREATE TABLE \\[${OTHER}\\]\\.\\[app\\]\\.\\[source\\] \\(`))
      expect(ran).toContain(
        `CREATE NONCLUSTERED INDEX [ix_source_qty] ON [${OTHER}].[app].[source] ([qty] DESC) INCLUDE ([code]) WHERE ([qty]>(0))`,
      )
      expect(ran.some((t) => t.startsWith(`EXEC [${OTHER}].sys.sp_addextendedproperty`))).toBe(true)
      // only the reference of the table to itself crosses; no trigger does
      expect(ran.filter((t) => t.includes('FOREIGN KEY'))).toEqual([
        `ALTER TABLE [${OTHER}].[app].[source] ADD CONSTRAINT [fk_source_boss] FOREIGN KEY ([boss]) REFERENCES [app].[source] ([id])`,
      ])
      expect(ran.some((t) => t.includes('TRIGGER'))).toBe(false)
      expect(
        await adminRows(OTHER, 'SELECT CONVERT(nvarchar(10), id), code FROM app.source ORDER BY id'),
      ).toEqual([
        ['1', 'a'],
        ['2', 'b'],
      ])
      expect(
        await scalar(
          "SELECT CONVERT(nvarchar(max), value) FROM sys.extended_properties WHERE major_id = OBJECT_ID(N'app.source') AND minor_id = 0",
          OTHER,
        ),
      ).toBe('The source')
    }))

  it('copies no database by itself: the app copies one through the dump', () =>
    h.using(async (s) => {
      const e = await ddl
        .copy?.(s, { source: at(), target: ref(1, ['database', MADE]), content: 'structure_and_data' })
        .catch((x: unknown) => x)
      expect(h.engine.connector.normaliseError(e)?.sqlState).toBe('0A000')
    }))
})
