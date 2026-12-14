/** The statement builders of the ddl port, the copy and the normalization that need no server. */
import type { Cell } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { planned } from '../src/server/ddl/common.ts'
import { copyBatches, nameOnCopy } from '../src/server/ddl/copy.ts'
import { factsInternals } from '../src/server/ddl/facts.ts'
import {
  mssqlComposeConstraint as composeConstraint,
  mssqlParseConstraint as parseConstraint,
  mssqlPutTogether as putTogether,
  mssqlTakeApart as takeApart,
} from '../src/server/ddl/parts.ts'
import {
  type ColumnState,
  type TableState,
  mssqlAlterTable as alterTable,
  mssqlCreateTable as createTable,
} from '../src/server/ddl/table.ts'
import { mssqlKeyParts as keyParts, stepBatches } from '../src/server/normalization.ts'

const col = (name: string, type: string, more: Partial<ColumnState> = {}): ColumnState => ({
  id: name,
  name,
  type,
  collation: null,
  notNull: false,
  default: null,
  identity: null,
  computed: null,
  rowversion: false,
  comment: null,
  ...more,
})
const table = (more: Partial<TableState> = {}): TableState => ({
  objectId: '1',
  schema: 'dbo',
  name: 't',
  code: 'U',
  comment: null,
  columns: [
    col('id', 'int', { notNull: true }),
    col('name', 'nvarchar(50)'),
    col('qty', 'int', { default: { name: 'DF_t_qty', expression: '((0))', systemNamed: false } }),
  ],
  indexes: [
    {
      name: 'PK_t',
      type: 'CLUSTERED',
      unique: true,
      primary: true,
      uniqueConstraint: false,
      filter: null,
      keys: [{ column: 'id', descending: false }],
      included: [],
      fillFactor: 0,
      disabled: false,
      comment: null,
    },
  ],
  checks: [],
  foreign: [],
  ...more,
})
const list = (rows: Record<string, Cell>[]): Cell => ({ list: rows.map((map) => ({ map })) })
const form = (
  t: TableState,
  change: (c: Record<string, Cell>[]) => Record<string, Cell>[] = (c) => c,
): Record<string, Cell> => ({
  name: t.name,
  schema: t.schema,
  columns: list(
    change(
      t.columns.map((c) => ({
        name: c.name,
        was: c.name,
        type: c.computed !== null ? null : c.type,
        notNull: String(c.notNull),
        primaryKey: String(t.indexes.some((i) => i.primary && i.keys.some((k) => k.column === c.name))),
        default: c.default?.expression ?? null,
        defaultName: c.default?.name ?? null,
        identity: String(c.identity !== null),
        computed: c.computed?.expression ?? null,
        persisted: String(c.computed?.persisted ?? false),
        collation: c.collation,
        comment: c.comment,
      })),
    ),
  ),
})

describe('createTable', () => {
  it('refuses a table without columns, a column named twice, and a type that is no type', () => {
    const a = { database: 'd', schema: 'dbo', table: null, name: 't' }
    expect(() => createTable(a, { name: 't', columns: list([]) })).toThrow(/at least one column/)
    expect(() =>
      createTable(a, {
        name: 't',
        columns: list([
          { name: 'a', type: 'int' },
          { name: 'A', type: 'int' },
        ]),
      }),
    ).toThrow(/named twice/)
    expect(() =>
      createTable(a, { name: 't', columns: list([{ name: 'a', type: 'int); DROP TABLE x --' }]) }),
    ).toThrow(/no data type/)
    expect(() =>
      createTable(a, { name: 't', columns: list([{ name: 'a', type: 'int', collation: 'x y' }]) }),
    ).toThrow(/no collation/)
  })
})

describe('alterTable', () => {
  it('writes nothing for a form that changes nothing', () => {
    expect(alterTable(table(), form(table()))).toEqual([])
  })
  it('drops what is on a column that leaves', () => {
    const t = table({
      indexes: [
        ...table().indexes,
        {
          name: 'ix',
          type: 'NONCLUSTERED',
          unique: false,
          primary: false,
          uniqueConstraint: false,
          filter: null,
          keys: [{ column: 'qty', descending: false }],
          included: [],
          fillFactor: 0,
          disabled: false,
          comment: null,
        },
      ],
      checks: [{ name: 'ck', definition: '([qty]>(0))', disabled: false, comment: null }],
      foreign: [
        {
          name: 'fk',
          columns: ['qty'],
          refSchema: 'dbo',
          refTable: 'u',
          refColumns: ['id'],
          onDelete: 'NO ACTION',
          onUpdate: 'NO ACTION',
          disabled: false,
          comment: null,
        },
      ],
    })
    expect(
      alterTable(
        t,
        form(t, (c) => c.filter((x) => x.name !== 'qty')),
      ),
    ).toEqual([
      'ALTER TABLE [dbo].[t] DROP CONSTRAINT [fk]',
      'DROP INDEX [ix] ON [dbo].[t]',
      'ALTER TABLE [dbo].[t] DROP CONSTRAINT [ck]',
      'ALTER TABLE [dbo].[t] DROP CONSTRAINT [DF_t_qty]',
      'ALTER TABLE [dbo].[t] DROP COLUMN [qty]',
    ])
  })
  it('takes a foreign key off a column whose collation changes, and puts it back as it was', () => {
    const t = table({
      foreign: [
        {
          name: 'fk',
          columns: ['name'],
          refSchema: 'dbo',
          refTable: 'u',
          refColumns: ['name'],
          onDelete: 'CASCADE',
          onUpdate: 'NO ACTION',
          disabled: true,
          comment: 'Why',
        },
      ],
    })
    expect(
      alterTable(
        t,
        form(t, (c) => c.map((x) => (x.name === 'name' ? { ...x, collation: 'Latin1_General_BIN2' } : x))),
      ),
    ).toEqual([
      'ALTER TABLE [dbo].[t] DROP CONSTRAINT [fk]',
      'ALTER TABLE [dbo].[t] ALTER COLUMN [name] nvarchar(50) COLLATE Latin1_General_BIN2 NULL',
      'ALTER TABLE [dbo].[t] WITH NOCHECK ADD CONSTRAINT [fk] FOREIGN KEY ([name]) REFERENCES [dbo].[u] ([name]) ON DELETE CASCADE',
      'ALTER TABLE [dbo].[t] NOCHECK CONSTRAINT [fk]',
      expect.stringMatching(
        /sp_addextendedproperty .*N'Why'.*@level2type = N'CONSTRAINT', @level2name = N'fk'/,
      ),
    ])
  })
  it('refuses to drop a column a computed column is made from', () => {
    const t = table({
      columns: [
        ...table().columns,
        col('double', 'int', { computed: { expression: '([qty]*(2))', persisted: false } }),
      ],
    })
    expect(() =>
      alterTable(
        t,
        form(t, (c) => c.filter((x) => x.name !== 'qty')),
      ),
    ).toThrow(/computed column "double" uses "qty"/)
  })
  it('refuses two fields of the form for one column', () => {
    const t = table()
    expect(() =>
      alterTable(
        t,
        form(t, (c) => [...c, { ...c[1], name: 'again' }]),
      ),
    ).toThrow(/same column/)
  })
})

describe('constraint parts', () => {
  it('reads a definition into parts and writes the same definition back', () => {
    for (const text of [
      'PRIMARY KEY CLUSTERED ([id])',
      'UNIQUE NONCLUSTERED ([a], [b])',
      'UNIQUE ([a])',
      'CHECK ([qty]>(0))',
      'FOREIGN KEY ([a], [b]) REFERENCES [s].[t] ([x], [y]) ON DELETE CASCADE ON UPDATE SET DEFAULT',
    ]) {
      const parts = parseConstraint(text)
      expect(parts, text).not.toBeNull()
      expect(composeConstraint(parts as NonNullable<typeof parts>), text).toBe(text)
    }
    // what the builder has no field for stays text
    expect(takeApart('constraint', 'DEFAULT ((0)) FOR [qty]')).toBeNull()
    expect(takeApart('constraint', 'PRIMARY KEY ([id]) WITH (FILLFACTOR = 80)')).toBeNull()
  })
  it('refuses parts that make no constraint', () => {
    expect(() =>
      putTogether('constraint', { type: 'foreign', columns: ['a'], refTable: '', refColumns: [] }),
    ).toThrow(/needs its columns/)
    expect(() => putTogether('constraint', { type: 'primary', columns: [] })).toThrow(/at least one column/)
    expect(() => putTogether('constraint', { type: 'exclusion' })).toThrow(/no kind of constraint/)
    expect(() => putTogether('index-key', { columns: [] })).toThrow(/at least one column/)
  })
})

describe('copies', () => {
  it('names a constraint of the copy after the copy', () => {
    expect(nameOnCopy('PK_orders', 'orders', 'orders_2024')).toBe('PK_orders_2024')
    expect(nameOnCopy('pk', 'orders', 'archive')).toBe('pk_archive')
    expect(nameOnCopy('PK_Orders_x', 'orders', 'o2')).toBe('PK_o2_x')
  })
  it('leaves the columns the server writes out of the records it copies', () => {
    const t = table({
      columns: [
        ...table().columns,
        col('rv', 'rowversion', { rowversion: true, notNull: true }),
        col('twice', 'int', { computed: { expression: '([qty]*(2))', persisted: false } }),
      ],
    })
    const plan = {
      source: t,
      database: 'd',
      target: { database: 'd', schema: 'dbo', name: 'u' },
      triggers: [],
      targetColumns: null,
      dropTarget: true,
      foreignKeys: true,
    }
    const ran = copyBatches({ ...plan, content: 'structure_and_data' })
    expect(ran[0]).toBe("IF OBJECT_ID(N'[dbo].[u]', N'U') IS NOT NULL DROP TABLE [dbo].[u]")
    expect(ran[ran.length - 1]).toBe(
      'INSERT INTO [dbo].[u] ([id], [name], [qty])\nSELECT [id], [name], [qty] FROM [dbo].[t]',
    )
    expect(() => copyBatches({ ...plan, content: 'data' })).toThrow(/There is no table/)
    expect(() =>
      copyBatches({
        ...plan,
        content: 'data',
        targetColumns: [{ name: 'other', written: false, identity: false }],
      }),
    ).toThrow(/no column in common/)
    expect(() =>
      copyBatches({ ...plan, target: { database: 'D', schema: 'DBO', name: 'T' }, content: 'structure' }),
    ).toThrow(/another name/)
  })
})

describe('normalization', () => {
  it('lists the proper parts of a key, smallest first', () => {
    expect(keyParts(['a', 'b', 'c'])).toEqual([['a'], ['b'], ['c'], ['a', 'b'], ['a', 'c'], ['b', 'c']])
    expect(keyParts(['a'])).toEqual([])
  })
  it('writes a split: the new table, its key made NOT NULL where it took NULL, the columns out of the source', () => {
    expect(
      stepBatches(table(), {
        kind: 'split',
        container: { server: 1, path: [] },
        key: ['name'],
        dependents: ['qty'],
        target: 'names',
      }),
    ).toEqual([
      'SELECT DISTINCT [name], [qty] INTO [dbo].[names] FROM [dbo].[t]',
      'ALTER TABLE [dbo].[names] ALTER COLUMN [name] nvarchar(50) NOT NULL',
      'ALTER TABLE [dbo].[names] ADD PRIMARY KEY ([name])',
      'ALTER TABLE [dbo].[t] DROP CONSTRAINT [DF_t_qty]',
      'ALTER TABLE [dbo].[t] DROP COLUMN [qty]',
    ])
  })
  it('writes the move of a repeating group', () => {
    const t = table({
      columns: [
        col('id', 'int', { notNull: true }),
        col('phone1', 'varchar(20)'),
        col('phone2', 'varchar(20)'),
      ],
    })
    expect(
      stepBatches(t, {
        kind: 'move-group',
        container: { server: 1, path: [] },
        key: ['id'],
        group: ['phone1', 'phone2'],
        target: 'phones',
        field: 'phone',
      }),
    ).toEqual([
      'SELECT [id], [phone1] AS [phone] INTO [dbo].[phones] FROM [dbo].[t] WHERE [phone1] IS NOT NULL\nUNION\nSELECT [id], [phone2] AS [phone] FROM [dbo].[t] WHERE [phone2] IS NOT NULL',
      'ALTER TABLE [dbo].[t] DROP COLUMN [phone1], [phone2]',
    ])
    expect(() =>
      stepBatches(t, {
        kind: 'move-group',
        container: { server: 1, path: [] },
        key: ['id'],
        group: ['id'],
        target: 'x',
        field: 'phone',
      }),
    ).toThrow(/part of the group/)
    expect(() =>
      stepBatches(t, {
        kind: 'split',
        container: { server: 1, path: [] },
        key: ['id'],
        dependents: ['nope'],
        target: 'x',
      }),
    ).toThrow(/No column nope/)
  })
})

describe('the call of a routine', () => {
  const routine = (
    code: string,
    parameters: { name: string; type: string; output?: boolean; hasDefault?: boolean; binary?: boolean }[],
  ) => ({
    schema: 's',
    name: "o'r",
    code,
    definition: null,
    comment: null,
    parameters: parameters.map((p) => ({
      output: false,
      readOnly: false,
      hasDefault: false,
      binary: false,
      ...p,
    })),
    returns: null,
    columns: [],
  })
  it('writes every value as a constant and never as text of the statement', () => {
    const r = routine('P', [
      { name: '@a', type: 'int' },
      { name: '@b', type: 'varbinary(8)', binary: true },
    ])
    expect(factsInternals.routineCallText(r, [{ value: "1; DROP TABLE t --'" }, { value: '0xZZ' }])).toBe(
      "DECLARE @return_value int;\nEXEC @return_value = [s].[o'r] @a = N'1; DROP TABLE t --''', @b = N'0xZZ';\nSELECT @return_value AS [Return value];",
    )
    expect(factsInternals.routineCallText(r, [{ value: null }, { value: '0x00ff' }])).toContain(
      '@a = NULL, @b = 0x00ff',
    )
    expect(() => factsInternals.routineCallText(r, [{ value: '1' }, { value: '2' }, { value: '3' }])).toThrow(
      /takes 2 values/,
    )
    expect(() =>
      factsInternals.routineCallText(routine('P', [{ name: '@a; DROP', type: 'int', output: true }]), []),
    ).toThrow(/no parameter name/)
    expect(() => factsInternals.routineCallText(routine('AF', []), [])).toThrow(/aggregate/)
  })
})

describe('what a statement of a change costs', () => {
  const classes = (text: string) => planned([text])[0]?.step?.classes
  it('names what loses data, what cannot be rolled back and what reads every row', () => {
    expect(classes('DROP TABLE [s].[t]')).toEqual(['destructive'])
    expect(classes('ALTER TABLE [s].[t] DROP COLUMN [a], [b]')).toEqual(['destructive'])
    expect(classes('DROP DATABASE [d]')).toEqual(['destructive', 'non-transactional'])
    expect(classes('CREATE DATABASE [d] COLLATE Latin1_General_100_CS_AS')).toEqual(['non-transactional'])
    expect(classes('ALTER TABLE [s].[t] ALTER COLUMN [a] bigint NOT NULL')).toEqual(['rewrite', 'long-lock'])
    expect(classes('CREATE UNIQUE NONCLUSTERED INDEX [i] ON [s].[t] ([a])')).toEqual(['scan', 'long-lock'])
    expect(classes('ALTER TABLE [s].[t] ADD CONSTRAINT [pk] PRIMARY KEY ([a])')).toEqual([
      'scan',
      'long-lock',
    ])
    expect(
      classes('ALTER TABLE [s].[t] ADD CONSTRAINT [fk] FOREIGN KEY ([a]) REFERENCES [s].[u] ([a])'),
    ).toEqual(['scan'])
  })
  it('takes the rest for a change of the catalogue, and keeps the statement as it is', () => {
    const [q] = planned(['ALTER TABLE [s].[t] DROP CONSTRAINT [DF_t_a]'])
    expect(q?.step?.classes).toEqual(['metadata'])
    expect(q?.step?.statement).toBe(q?.text)
    expect(classes("EXEC sys.sp_rename N'[s].[t].[a]', N'b', N'COLUMN'")).toEqual(['metadata'])
    expect(classes('ALTER TABLE [s].[t] ADD [note] nvarchar(100) NULL')).toEqual(['metadata'])
  })
})
