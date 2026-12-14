/**
 * The `nativeDump` port against a real server: a database of every kind of column and object is
 * exported and loaded into an empty database, and the two are compared: their objects, the
 * statements of each (the Definition tab), the state of constraints, triggers, identities and
 * sequences, and every value, compared by the server itself (EXCEPT, both ways). Then the options
 * of an export, an import's handling of GO, errors and transactions, and the CSV and text paths.
 */
import { type Cell, type ObjectRef, type ResultItem, ref } from '@bettermyadmin/engine-api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type MssqlSession, mssqlCopyByDump } from '../../src/server/index.ts'
import { admin, adminRows, dropDatabase, freshDatabase, harness, inDatabase } from './support.ts'

const DB = `bmas_dump_${process.pid}`
const COPY = `bmas_dump_copy_${process.pid}`
const SCRATCH = `bmas_dump_scratch_${process.pid}`
const h = harness(DB)
const port = h.engine.feature('nativeDump') as NonNullable<ReturnType<typeof h.engine.feature<'nativeDump'>>>
const definitions = h.engine.feature('definitions') as NonNullable<
  ReturnType<typeof h.engine.feature<'definitions'>>
>
const dbRef = (db: string): ObjectRef => ref(1, ['database', db])
const obj = (db: string, kind: string, name: string, schema = 'app'): ObjectRef =>
  ref(1, ['database', db], ['schema', schema], [kind, name])

/** A string with what a script has to keep: quotes, a NUL, line breaks, a GO line, non-Latin text. */
const TRICKY = "it''s' + NCHAR(0) + N'\r\nGO\r\n-- not a comment /* nor this */ 日本語 😀"

const FIXTURE: (string | string[])[] = [
  'CREATE SCHEMA app',
  'CREATE SCHEMA [odd ]]name]',
  'CREATE TYPE app.code FROM nvarchar(12) NOT NULL',
  "CREATE TYPE app.lines AS TABLE (n int NOT NULL PRIMARY KEY, label nvarchar(40) NULL DEFAULT (N'x'), CHECK (n > 0))",
  'CREATE SEQUENCE app.ticket AS bigint START WITH 100 INCREMENT BY 7 MINVALUE 1 MAXVALUE 100000 NO CYCLE CACHE 10',
  'CREATE SEQUENCE app.ring AS int START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 3 CYCLE NO CACHE',
  'CREATE FUNCTION app.double_it (@a int) RETURNS bigint WITH SCHEMABINDING AS BEGIN RETURN CONVERT(bigint, @a) * 2 END',
  `CREATE TABLE app.kinds (
     id int IDENTITY(5, 3) NOT NULL CONSTRAINT pk_kinds PRIMARY KEY,
     b bit NULL, ti tinyint NULL, si smallint NULL, i int NULL, bi bigint NULL,
     dec decimal(38, 10) NULL, num numeric(5, 0) NULL, m money NULL, sm smallmoney NULL,
     f float NULL, r real NULL,
     c char(5) NULL, vc varchar(100) NULL, vcm varchar(max) NULL, nc nchar(4) NULL, nv nvarchar(200) NULL, nvm nvarchar(max) NULL,
     t text NULL, nt ntext NULL, img image NULL,
     bin binary(4) NULL, vb varbinary(50) NULL, vbm varbinary(max) NULL,
     d date NULL, dt datetime NULL, sdt smalldatetime NULL, dt2 datetime2(7) NULL, dt2s datetime2(0) NULL,
     dto datetimeoffset(7) NULL, tm time(7) NULL,
     g uniqueidentifier NULL, x xml NULL, v sql_variant NULL,
     h hierarchyid NULL, geo geometry NULL, geog geography NULL,
     code app.code NULL,
     ticket bigint NOT NULL CONSTRAINT df_kinds_ticket DEFAULT (NEXT VALUE FOR app.ticket),
     doubled AS (app.double_it(i)),
     total AS (CONVERT(bigint, ISNULL(i, 0)) + ISNULL(si, 0)) PERSISTED,
     rv rowversion,
     CONSTRAINT ck_kinds_i CHECK (i IS NULL OR i >= -2147483648),
     CONSTRAINT ck_kinds_off CHECK (ti IS NULL OR ti < 200)
   )`,
  'ALTER TABLE app.kinds NOCHECK CONSTRAINT ck_kinds_off',
  `CREATE TABLE app.parent (
     id int NOT NULL CONSTRAINT pk_parent PRIMARY KEY NONCLUSTERED,
     name nvarchar(50) NOT NULL CONSTRAINT df_parent_name DEFAULT (N'none'),
     boss int NULL CONSTRAINT fk_parent_boss REFERENCES app.parent (id),
     CONSTRAINT uq_parent_name UNIQUE (name)
   )`,
  'CREATE CLUSTERED INDEX ix_parent_boss ON app.parent (boss)',
  `CREATE TABLE app.child (
     parent_id int NOT NULL CONSTRAINT fk_child_parent REFERENCES app.parent (id) ON DELETE CASCADE ON UPDATE CASCADE,
     n smallint NOT NULL,
     note nvarchar(100) NULL,
     CONSTRAINT pk_child PRIMARY KEY (parent_id, n DESC)
   )`,
  'CREATE UNIQUE INDEX ix_child_note ON app.child (note) INCLUDE (n) WHERE note IS NOT NULL',
  `CREATE TABLE app.loose (
     id int NOT NULL CONSTRAINT pk_loose PRIMARY KEY,
     parent_id int NULL CONSTRAINT fk_loose_parent REFERENCES app.parent (id)
   )`,
  'ALTER TABLE app.loose NOCHECK CONSTRAINT fk_loose_parent',
  'CREATE TABLE app.only_identity (id int IDENTITY(1, 1) NOT NULL PRIMARY KEY)',
  'CREATE TABLE app.emptied (id bigint IDENTITY(1, 10) NOT NULL PRIMARY KEY, x int NULL)',
  'CREATE TABLE [odd ]]name].[a table] ([the key] int NOT NULL PRIMARY KEY, [va]]lue] nvarchar(10) NULL)',
  'CREATE VIEW app.family WITH SCHEMABINDING AS SELECT p.id, p.name, c.n FROM app.parent p JOIN app.child c ON c.parent_id = p.id',
  'CREATE VIEW app.family_names AS SELECT name FROM app.family',
  'CREATE FUNCTION app.children_of (@id int) RETURNS TABLE AS RETURN (SELECT n, note FROM app.child WHERE parent_id = @id)',
  'CREATE FUNCTION app.counted () RETURNS @t TABLE (n int) AS BEGIN INSERT @t SELECT COUNT(*) FROM app.parent; RETURN END',
  'CREATE PROCEDURE app.add_parent @id int, @name nvarchar(50) AS INSERT app.parent (id, name) VALUES (@id, @name)',
  'CREATE PROCEDURE app.take_lines @lines app.lines READONLY AS SELECT COUNT(*) FROM @lines',
  // batches of one connection
  ['SET QUOTED_IDENTIFIER OFF', 'CREATE PROCEDURE app.old_style AS SELECT "a string"'],
  'CREATE TABLE app.audit (at datetime2 NOT NULL DEFAULT SYSDATETIME(), what nvarchar(100) NOT NULL)',
  "CREATE TRIGGER app.parent_added ON app.parent AFTER INSERT AS BEGIN SET NOCOUNT ON; INSERT app.audit (what) VALUES (N'added') END",
  "CREATE TRIGGER app.parent_changed ON app.parent AFTER UPDATE AS BEGIN SET NOCOUNT ON; INSERT app.audit (what) VALUES (N'changed') END",
  'DISABLE TRIGGER app.parent_changed ON app.parent',
  'CREATE TRIGGER app.family_insert ON app.family_names INSTEAD OF INSERT AS BEGIN SET NOCOUNT ON END',
  "CREATE TRIGGER ddl_watch ON DATABASE FOR CREATE_PROCEDURE AS BEGIN SET NOCOUNT ON; PRINT 'created' END",
  'CREATE SYNONYM app.folks FOR app.parent',
  'CREATE SYNONYM dbo.elsewhere FOR other_db.dbo.thing',
  // the rows
  `INSERT app.kinds (b, ti, si, i, bi, dec, num, m, sm, f, r, c, vc, vcm, nc, nv, nvm, t, nt, img, bin, vb, vbm,
     d, dt, sdt, dt2, dt2s, dto, tm, g, x, v, h, geo, geog, code) VALUES
   (1, 255, -32768, -2147483648, -9223372036854775808, 1234567890123456789012345678.0123456789, -99999,
    -922337203685477.5808, 214748.3647, 0.1, CAST(0.1 AS real), 'ab', 'plain ''quoted''', REPLICATE(CAST('x' AS varchar(max)), 9000),
    N'Ωmeg', N'${TRICKY}', REPLICATE(CAST(N'é' AS nvarchar(max)), 5000), 'old text', N'old ntext ✓', 0x0001FF,
    0xDEADBEEF, 0x, CAST(REPLICATE(CAST(0xAB AS varbinary(max)), 70000) AS varbinary(max)),
    '0001-01-01', '1753-01-01T00:00:00.003', '2079-06-06T23:59:00', '9999-12-31T23:59:59.9999999', '2000-02-29T12:34:56',
    '2020-05-06T07:08:09.1234567-05:30', '23:59:59.9999999', 'B85D9A2E-58C4-4F0B-8F58-3E3B2B5F6A7C',
    N'<a x="1">t &amp; u<b/></a>', CAST(CAST(1.5 AS decimal(10, 3)) AS sql_variant), hierarchyid::Parse('/1/2.5/'),
    geometry::Parse('POLYGON((0 0, 3 0, 3 3, 0 0))'), geography::Parse('POINT(-122.34 47.65)'), N'CODE-1'),
   (0, 0, 0, 0, 0, 0, 0, 0, 0, 1.7976931348623157E+308, CAST(3.4E+38 AS real), '', '', '', N'', N'', N'', '', N'', 0x,
    0x00000000, 0x00, 0x, '9999-12-31', '9999-12-31T23:59:59.997', '1900-01-01T00:00:00', '0001-01-01', '0001-01-01',
    '0001-01-01T00:00:00-14:00', '00:00:00', '00000000-0000-0000-0000-000000000000', N'', CAST(CAST(N'unicode ✓' AS nvarchar(20)) AS sql_variant),
    hierarchyid::GetRoot(), geometry::Parse('POINT EMPTY'), geography::Parse('LINESTRING(0 0, 1 1)'), N''),
   (NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, -2.2250738585072014E-308, CAST(-1.17549435E-38 AS real),
    NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
    NULL, NULL, CAST(CAST('2001-02-03T04:05:06.789' AS datetime) AS sql_variant), NULL, NULL, NULL, NULL)`,
  `INSERT app.kinds (f, v) VALUES (1e-10, CAST(CAST(SYSDATETIME() AS datetime2(3)) AS sql_variant)), (2.5, CAST(CAST(0x0102 AS varbinary(10)) AS sql_variant)),
     (NULL, CAST(CAST(12.5 AS float) AS sql_variant)), (NULL, CAST(CAST(N'x' AS nchar(3)) AS sql_variant)), (NULL, CAST(CAST(7 AS bigint) AS sql_variant)), (NULL, CAST(CAST('12:00' AS time(2)) AS sql_variant)),
     (NULL, CAST(CAST(1.25 AS money) AS sql_variant)), (NULL, CAST(CAST('2020-01-01T10:00:00+02:00' AS datetimeoffset(4)) AS sql_variant))`,
  'DELETE app.kinds WHERE id = 14',
  "INSERT app.parent (id, name, boss) VALUES (1, N'root', NULL), (2, N'two', 1), (3, N'three', 2)",
  "INSERT app.child (parent_id, n, note) VALUES (1, 1, N'one'), (1, 2, NULL), (3, 1, N'x')",
  'INSERT app.loose (id, parent_id) VALUES (1, 999)',
  'INSERT app.only_identity DEFAULT VALUES',
  'INSERT app.only_identity DEFAULT VALUES',
  'INSERT app.emptied (x) VALUES (1), (2)',
  'DELETE app.emptied',
  "INSERT [odd ]]name].[a table] VALUES (1, N'a]b')",
  'SELECT NEXT VALUE FOR app.ring',
  'SELECT NEXT VALUE FOR app.ring',
  'SELECT NEXT VALUE FOR app.ring',
  'SELECT NEXT VALUE FOR app.ring',
]

const decoder = new TextDecoder()
async function exportText(
  db: string,
  objects: ObjectRef[],
  options: Record<string, Cell> = {},
): Promise<string> {
  const s = await h.dedicated(inDatabase(db))
  let out = ''
  try {
    await port.export(
      s,
      { objects, options },
      {
        write: async (c) => {
          out += typeof c === 'string' ? c : decoder.decode(c)
        },
      },
    )
  } finally {
    s.release()
  }
  return out
}

/** The text as bytes in pieces of `size`, so that GO lines, characters and line breaks are cut. */
async function* pieces(text: string | Uint8Array, size: number): AsyncIterable<Uint8Array> {
  const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text
  for (let i = 0; i < bytes.length; i += size) yield bytes.slice(i, i + size)
}

async function importText(
  db: string,
  text: string | Uint8Array,
  options: Record<string, Cell> = {},
  onError: 'stop' | 'continue' = 'stop',
  size = 4093,
): Promise<ResultItem[]> {
  const s = await h.dedicated(inDatabase(db))
  const items: ResultItem[] = []
  try {
    for await (const item of port.import(s, pieces(text, size), { scope: dbRef(db), onError, options }))
      items.push(item)
  } finally {
    s.release()
  }
  return items
}

const errorsOf = (items: ResultItem[]) =>
  items.flatMap((i) => (i.kind === 'error' ? [`${i.line}: ${i.error.message}`] : []))

/** What a database holds, as rows the server gives the same for both copies. */
async function inventory(db: string): Promise<Record<string, Cell[][]>> {
  const q = (text: string) => adminRows(db, text)
  return {
    objects: await q(`SELECT sc.name, o.name, RTRIM(o.type), ISNULL(OBJECT_NAME(o.parent_object_id), '')
                        FROM sys.objects o JOIN sys.schemas sc ON sc.schema_id = o.schema_id
                       WHERE o.is_ms_shipped = 0 AND o.type <> 'TT' AND NOT EXISTS (SELECT 1 FROM sys.table_types tt
                             WHERE tt.type_table_object_id = o.parent_object_id) ORDER BY 1, 2, 3`),
    schemas: await q('SELECT name FROM sys.schemas WHERE schema_id BETWEEN 5 AND 16383 ORDER BY name'),
    types:
      await q(`SELECT SCHEMA_NAME(schema_id), name, CONVERT(nvarchar(1), is_table_type), max_length, CONVERT(nvarchar(1), is_nullable)
                      FROM sys.types WHERE is_user_defined = 1 ORDER BY 1, 2`),
    indexes:
      await q(`SELECT OBJECT_NAME(i.object_id), i.name, i.type_desc, CONVERT(nvarchar(1), i.is_unique), ISNULL(i.filter_definition, '')
                        FROM sys.indexes i JOIN sys.objects o ON o.object_id = i.object_id
                       WHERE o.is_ms_shipped = 0 AND o.type = 'U' AND i.index_id > 0 ORDER BY 1, 2`),
    foreignKeys:
      await q(`SELECT name, CONVERT(nvarchar(1), is_disabled), CONVERT(nvarchar(1), is_not_trusted),
                                 delete_referential_action_desc, update_referential_action_desc FROM sys.foreign_keys ORDER BY name`),
    checks: await q(`SELECT name, CONVERT(nvarchar(1), is_disabled), definition FROM sys.check_constraints
                      WHERE NOT EXISTS (SELECT 1 FROM sys.table_types tt WHERE tt.type_table_object_id = parent_object_id)
                      ORDER BY name`),
    triggers:
      await q(`SELECT name, CONVERT(nvarchar(1), is_disabled), CONVERT(nvarchar(1), is_instead_of_trigger), parent_class_desc
                         FROM sys.triggers ORDER BY name`),
    // the last values differ where a reseed stands for rows deleted: the next values are compared below
    identities:
      await q(`SELECT OBJECT_NAME(object_id), CONVERT(nvarchar(40), seed_value), CONVERT(nvarchar(40), increment_value)
                           FROM sys.identity_columns
                          WHERE OBJECTPROPERTY(object_id, 'IsUserTable') = 1 ORDER BY 1`),
    // a sequence that has given values is restarted where it was: its start value is that one
    sequences:
      await q(`SELECT name, CONVERT(nvarchar(40), minimum_value), CONVERT(nvarchar(1), is_cycling), CONVERT(nvarchar(40), increment)
                          FROM sys.sequences ORDER BY name`),
    modules:
      await q(`SELECT OBJECT_NAME(object_id), CONVERT(nvarchar(1), uses_ansi_nulls), CONVERT(nvarchar(1), uses_quoted_identifier),
                             CONVERT(nvarchar(1), is_schema_bound) FROM sys.sql_modules ORDER BY 1`),
  }
}

/** The rows of `table` in `a` that `b` does not have, compared by the server (non-comparable types as bytes or text). */
async function differences(a: string, b: string, table: string): Promise<Cell[][]> {
  const columns = await adminRows(
    a,
    `SELECT c.name, TYPE_NAME(c.system_type_id), CONVERT(nvarchar(1), t.is_assembly_type)
       FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id
      WHERE c.object_id = OBJECT_ID(N'${table.replace(/'/g, "''")}') AND TYPE_NAME(c.system_type_id) <> 'timestamp'
      ORDER BY c.column_id`,
  )
  const list = columns
    .map(([name, type, clr]) => {
      const c = `[${String(name).replace(/]/g, ']]')}]`
      if (clr === '1' || type === 'image') return `CONVERT(varbinary(max), ${c})`
      if (type === 'xml' || type === 'ntext') return `CONVERT(nvarchar(max), ${c})`
      if (type === 'text') return `CONVERT(varchar(max), ${c})`
      // sql_variant compares by family: its base type is compared too
      if (type === 'sql_variant')
        return `${c}, SQL_VARIANT_PROPERTY(${c}, 'BaseType'), SQL_VARIANT_PROPERTY(${c}, 'Scale')`
      return c
    })
    .join(', ')
  return adminRows('master', `SELECT ${list} FROM [${a}].${table} EXCEPT SELECT ${list} FROM [${b}].${table}`)
}

const TABLES = [
  'app.kinds',
  'app.parent',
  'app.child',
  'app.loose',
  'app.only_identity',
  'app.emptied',
  'app.audit',
  '[odd ]]name].[a table]',
]

const DEFINED: [string, string, string?][] = [
  ['type', 'code'],
  ['table', 'kinds'],
  ['table', 'parent'],
  ['table', 'child'],
  ['table', 'loose'],
  ['view', 'family'],
  ['view', 'family_names'],
  ['function', 'double_it'],
  ['function', 'children_of'],
  ['function', 'counted'],
  ['procedure', 'add_parent'],
  ['procedure', 'take_lines'],
  ['procedure', 'old_style'],
  ['trigger', 'parent_added'],
  ['trigger', 'parent_changed'],
  ['trigger', 'family_insert'],
  ['synonym', 'folks'],
  ['synonym', 'elsewhere', 'dbo'],
]

const definitionOf = (r: ObjectRef) =>
  h.using((s) => definitions.definition(s, r), inDatabase(r.path[0]?.name ?? ''))

beforeAll(async () => {
  await freshDatabase(DB)
  await freshDatabase(COPY)
  await freshDatabase(SCRATCH)
  for (const b of FIXTURE) await admin(DB, ...(Array.isArray(b) ? b : [b]))
})

afterAll(async () => {
  await h.close()
  await dropDatabase(DB)
  await dropDatabase(COPY)
  await dropDatabase(SCRATCH)
})

describe('a database, exported and loaded into an empty one', () => {
  let script = ''
  beforeAll(async () => {
    script = await exportText(DB, [])
    // small pieces: batches, characters and line breaks are cut across them
    const items = await importText(COPY, script, {}, 'stop', 1021)
    expect(errorsOf(items)).toEqual([])
    expect(items.at(-1)?.kind).toBe('done')
  }, 180000)

  it('writes objects in an order that loads, with the triggers last', () => {
    const at = (needle: string) => script.indexOf(needle)
    expect(at('CREATE TYPE [app].[code]')).toBeLessThan(at('CREATE TABLE [app].[kinds]'))
    expect(at('CREATE FUNCTION app.double_it')).toBeLessThan(at('CREATE TABLE [app].[kinds]'))
    expect(at('CREATE TABLE [app].[parent]')).toBeLessThan(at('CREATE VIEW app.family '))
    expect(at('CREATE VIEW app.family ')).toBeLessThan(at('CREATE VIEW app.family_names'))
    expect(at('INSERT INTO [app].[parent]')).toBeLessThan(at('CREATE TRIGGER app.parent_added'))
    expect(at('ADD CONSTRAINT [fk_child_parent]')).toBeGreaterThan(at('INSERT INTO [app].[child]'))
    expect(script).toContain('SET IDENTITY_INSERT [app].[kinds] ON;')
    expect(script).not.toMatch(/\bUSE\b/)
  })

  it('holds the same objects in the same state', async () => {
    expect(await inventory(COPY)).toEqual(await inventory(DB))
  })

  it('writes the same statements for every object', async () => {
    for (const [kind, name, schema] of DEFINED) {
      const [a, b] = [
        await definitionOf(obj(DB, kind, name, schema)),
        await definitionOf(obj(COPY, kind, name, schema)),
      ]
      expect(b.query.text, `${kind} ${name}`).toBe(a.query.text)
    }
  })

  it('holds the same values, to the last bit', async () => {
    for (const table of TABLES) {
      expect(await differences(DB, COPY, table), `${DB} - ${COPY}: ${table}`).toEqual([])
      expect(await differences(COPY, DB, table), `${COPY} - ${DB}: ${table}`).toEqual([])
      const count = `SELECT COUNT(*) FROM ${table}`
      expect(await adminRows(COPY, count)).toEqual(await adminRows(DB, count))
    }
  })

  it('goes on from where the identities and sequences were', async () => {
    const next = [
      'INSERT app.kinds (i) VALUES (1); SELECT CONVERT(nvarchar(20), SCOPE_IDENTITY())',
      'INSERT app.emptied (x) VALUES (1); SELECT CONVERT(nvarchar(20), SCOPE_IDENTITY())',
      'SELECT CONVERT(nvarchar(20), NEXT VALUE FOR app.ticket)',
      'SELECT CONVERT(nvarchar(20), NEXT VALUE FOR app.ring)',
    ]
    for (const q of next) expect(await adminRows(COPY, q), q).toEqual(await adminRows(DB, q))
  })

  it('loads into a database that already has it when the script drops first', async () => {
    const again = await exportText(DB, [], { drop: 'true' })
    const items = await importText(COPY, again)
    expect(errorsOf(items)).toEqual([])
    expect(await differences(DB, COPY, 'app.kinds')).toEqual([])
  })
})

describe('a copy by dump (DdlPort.copyByDump)', () => {
  it('copies the structure alone into an empty database, and the rows of a table into another', async () => {
    const target = `bmas_dump_shape_${process.pid}`
    await freshDatabase(target)
    try {
      const shape = await exportText(DB, [], mssqlCopyByDump('structure') as Record<string, Cell>)
      expect(errorsOf(await importText(target, shape))).toEqual([])
      expect(await adminRows(target, 'SELECT COUNT(*) FROM app.kinds')).toEqual([['0']])
      expect((await inventory(target)).foreignKeys).toEqual((await inventory(DB)).foreignKeys)
      // the rows of one table into the table of the same name there
      const rowsOnly = await exportText(
        DB,
        [obj(DB, 'table', 'parent')],
        mssqlCopyByDump('data') as Record<string, Cell>,
      )
      expect(errorsOf(await importText(target, rowsOnly))).toEqual([])
      expect(await differences(DB, target, 'app.parent')).toEqual([])
    } finally {
      await dropDatabase(target)
    }
  })
})

describe('exports of part of a database', () => {
  it('writes the tables named, their triggers, and no other object', async () => {
    const text = await exportText(DB, [obj(DB, 'table', 'parent'), obj(DB, 'table', 'child')])
    expect(text).toContain('CREATE TABLE [app].[parent]')
    expect(text).toContain('CREATE TABLE [app].[child]')
    expect(text).toContain('CREATE TRIGGER app.parent_added')
    expect(text).not.toContain('[app].[kinds]')
    expect(text).not.toContain('CREATE SCHEMA')
    // the parent's rows come before the child's
    expect(text.indexOf('INSERT INTO [app].[parent]')).toBeLessThan(text.indexOf('INSERT INTO [app].[child]'))
  })

  it('writes a schema with its CREATE SCHEMA', async () => {
    const text = await exportText(DB, [ref(1, ['database', DB], ['schema', 'odd ]name'])])
    expect(text).toContain("IF SCHEMA_ID(N'odd ]name') IS NULL EXEC (N'CREATE SCHEMA [odd ]]name]');")
    expect(text).toContain("(1, N'a]b')")
    expect(text).not.toContain('[app]')
  })

  it('writes the structure alone, or the rows alone', async () => {
    const structure = await exportText(DB, [obj(DB, 'table', 'parent')], { content: 'schema' })
    expect(structure).toContain('CREATE TABLE')
    expect(structure).not.toContain('INSERT INTO')
    const data = await exportText(DB, [obj(DB, 'table', 'parent')], {
      content: 'data',
      delete: 'true',
      disableTriggers: 'true',
      rowsPerInsert: '2',
    })
    expect(data).not.toContain('CREATE TABLE')
    expect(data).toContain('DELETE FROM [app].[parent];')
    expect(data).toContain('DISABLE TRIGGER [app].[parent_added] ON [app].[parent];')
    // the disabled trigger is not turned on
    expect(data).not.toContain('ENABLE TRIGGER [app].[parent_changed]')
    expect(data.match(/INSERT INTO \[app\]\.\[parent\]/g)?.length).toBe(2)
  })

  it('reads one snapshot where the database allows snapshot transactions', async () => {
    await admin('master', `ALTER DATABASE [${DB}] SET ALLOW_SNAPSHOT_ISOLATION ON`)
    try {
      const s = await h.dedicated(inDatabase(DB))
      try {
        let text = ''
        await port.export(
          s,
          { objects: [obj(DB, 'table', 'parent')], options: {} },
          {
            write: async (c) => {
              text += typeof c === 'string' ? c : decoder.decode(c)
            },
          },
        )
        expect(text).toContain('INSERT INTO [app].[parent]')
        // the transaction of the snapshot is over, and the session reads committed again
        expect(
          await s.rows(
            'SELECT CONVERT(nvarchar(10), @@TRANCOUNT), CONVERT(nvarchar(10), transaction_isolation_level) FROM sys.dm_exec_sessions WHERE session_id = @@SPID',
          ),
        ).toEqual([['0', '2']])
      } finally {
        s.release()
      }
    } finally {
      await admin('master', `ALTER DATABASE [${DB}] SET ALLOW_SNAPSHOT_ISOLATION OFF`)
    }
  })

  it('refuses another database, options it does not have and options that do not go together', async () => {
    await expect(exportText(DB, [dbRef(COPY)])).rejects.toThrow(/needs a connection of its own/)
    await expect(exportText(DB, [], { nonsense: 'true' })).rejects.toThrow(/no option/)
    await expect(exportText(DB, [], { delete: 'true' })).rejects.toThrow(/data-only/)
    await expect(exportText(DB, [], { rowsPerInsert: '1001' })).rejects.toThrow(/between 1 and 1000/)
  })
})

describe('import', () => {
  const reset = () =>
    admin(
      SCRATCH,
      "IF OBJECT_ID(N'dbo.t') IS NOT NULL DROP TABLE dbo.t",
      'CREATE TABLE dbo.t (n int PRIMARY KEY, s nvarchar(100) NULL)',
    )
  const rows = () => adminRows(SCRATCH, 'SELECT CONVERT(nvarchar(10), n), s FROM dbo.t ORDER BY n')

  it('cuts batches at GO lines the way sqlcmd does, GO n included, whatever the pieces', async () => {
    await reset()
    const script = [
      '-- a comment',
      "INSERT dbo.t VALUES (1, N'GO')",
      'go',
      "INSERT dbo.t VALUES (2, N'line",
      'GO',
      "still the string')",
      '/* GO',
      'GO */',
      'GO -- trailing comment',
      'DECLARE @n int = (SELECT MAX(n) FROM dbo.t); INSERT dbo.t VALUES (@n + 1, NULL)',
      'GO 3',
      'SELECT 1',
      'GO 0',
      "INSERT dbo.t VALUES (10, N'last, no GO')",
    ].join('\r\n')
    for (const size of [1, 2, 3, 7, 4096]) {
      await reset()
      const items = await importText(SCRATCH, script, {}, 'stop', size)
      expect(errorsOf(items), `pieces of ${size}`).toEqual([])
      expect(await rows(), `pieces of ${size}`).toEqual([
        ['1', 'GO'],
        ['2', 'line\r\nGO\r\nstill the string'],
        ['3', null],
        ['4', null],
        ['5', null],
        ['10', 'last, no GO'],
      ])
      const done = items.at(-1)
      expect(done?.kind === 'done' && done.message).toMatch(/^6 batches run; 9 rows affected/)
    }
  })

  it('reads UTF-16 with a byte order mark, as Management Studio saves scripts', async () => {
    await reset()
    const text = "INSERT dbo.t VALUES (1, N'日本語 😀')\r\nGO\r\n"
    const bytes = new Uint8Array(2 + text.length * 2)
    bytes.set([0xff, 0xfe])
    for (let i = 0; i < text.length; i++) {
      bytes[2 + i * 2] = text.charCodeAt(i) & 0xff
      bytes[3 + i * 2] = text.charCodeAt(i) >> 8
    }
    expect(errorsOf(await importText(SCRATCH, bytes, {}, 'stop', 5))).toEqual([])
    expect(await rows()).toEqual([['1', '日本語 😀']])
  })

  it('stops at the first error, or goes on, and says on which line of the script', async () => {
    const script =
      'INSERT dbo.t VALUES (1, NULL)\nGO\n\nINSERT dbo.t VALUES (1, NULL)\nGO\nINSERT dbo.t VALUES (2, NULL)\nGO\n'
    await reset()
    const stopped = await importText(SCRATCH, script)
    expect(errorsOf(stopped)).toEqual([expect.stringMatching(/^4: Violation of PRIMARY KEY/)])
    expect(await rows()).toEqual([['1', null]])
    await reset()
    const went = await importText(SCRATCH, script, {}, 'continue')
    expect(errorsOf(went)).toHaveLength(1)
    expect(await rows()).toEqual([
      ['1', null],
      ['2', null],
    ])
  })

  it('rolls everything back in one transaction', async () => {
    await reset()
    const script =
      'INSERT dbo.t VALUES (1, NULL)\nGO\nINSERT dbo.t VALUES (1, NULL)\nGO\nINSERT dbo.t VALUES (2, NULL)\nGO\n'
    const items = await importText(SCRATCH, script, { singleTransaction: 'true' }, 'continue')
    expect(errorsOf(items)).toHaveLength(1)
    expect(items.at(-1)?.kind === 'done' && items.at(-1)).toMatchObject({
      message: expect.stringMatching(/rolled back/),
    })
    expect(await rows()).toEqual([])
    const ok = await importText(
      SCRATCH,
      'INSERT dbo.t VALUES (1, NULL)\nGO\nINSERT dbo.t VALUES (2, NULL)\n',
      {
        singleTransaction: 'true',
      },
    )
    expect(errorsOf(ok)).toEqual([])
    expect(await rows()).toHaveLength(2)
  })

  it('refuses USE of another database unless told to ignore it', async () => {
    await reset()
    const script = `USE [${COPY}]\nGO\nINSERT dbo.t VALUES (1, NULL)\nGO\n`
    expect(errorsOf(await importText(SCRATCH, script))).toEqual([
      expect.stringMatching(/^1: The script changes the database/),
    ])
    expect(await rows()).toEqual([])
    expect(errorsOf(await importText(SCRATCH, script, { ignoreUse: 'true' }))).toEqual([])
    expect(await rows()).toEqual([['1', null]])
    // USE of the database the import is in is no change
    await reset()
    expect(
      errorsOf(await importText(SCRATCH, `USE [${SCRATCH}]\nGO\nINSERT dbo.t VALUES (1, NULL)\n`)),
    ).toEqual([])
  })
})

describe('CSV and text', () => {
  const run = async <T>(fn: (s: MssqlSession) => Promise<T>) => {
    const s = await h.dedicated(inDatabase(DB))
    try {
      return await fn(s)
    } finally {
      s.release()
    }
  }
  const bulkOut = (
    source: { container: ObjectRef; fields?: string[] } | { query: { language: string; text: string } },
    format: string,
    options: Record<string, Cell> = {},
  ) =>
    run(async (s) => {
      let out = ''
      const bulkExport = port.bulkExport as NonNullable<typeof port.bulkExport>
      await bulkExport(
        s,
        { source, format, options },
        {
          write: async (c) => {
            out += typeof c === 'string' ? c : decoder.decode(c)
          },
        },
      )
      return out
    })
  const bulkIn = (
    container: ObjectRef,
    text: string,
    format: string,
    more: { fields?: (string | null)[]; onConflict?: 'error' | 'skip'; options?: Record<string, Cell> } = {},
  ) =>
    run((s) =>
      (port.bulkImport as NonNullable<typeof port.bulkImport>)(s, pieces(text, 3), {
        container,
        format,
        ...more,
      }),
    )

  beforeAll(async () => {
    await admin(
      DB,
      'CREATE TABLE dbo.mirror (id int IDENTITY(1, 1) PRIMARY KEY, nv nvarchar(200) NULL, f float NULL, r real NULL, vb varbinary(50) NULL, dt datetime NULL, geo geometry NULL, total AS (id * 2))',
    )
  })

  it('writes a table and reads it back into an empty one, values and NULLs as they were', async () => {
    await admin(
      DB,
      "INSERT dbo.mirror (nv, f, r, vb, dt, geo) VALUES (N'a,\"b\"\r\nc', 0.1, 0.1, 0x00FF, '2001-02-03T04:05:06.007', geometry::Parse('POINT(1 2)')), (N'', NULL, NULL, 0x, NULL, NULL), (NULL, 1e300, 3.4e38, NULL, NULL, NULL)",
    )
    for (const format of ['csv', 'text']) {
      const out = await bulkOut({ container: obj(DB, 'table', 'mirror', 'dbo') }, format)
      if (format === 'csv') {
        expect(out.split('\n')[0]).toBe('id,nv,f,r,vb,dt,geo')
        expect(out).toContain('1,"a,""b""\r\nc",0.1,0.1,0x00FF,2001-02-03T04:05:06.007,0x0000000001')
        expect(out).toContain('2,"",,,0x,,')
      }
      await admin(
        DB,
        "IF OBJECT_ID(N'dbo.mirror2') IS NOT NULL DROP TABLE dbo.mirror2",
        'SELECT * INTO dbo.mirror2 FROM dbo.mirror WHERE 1 = 0',
      )
      await admin(DB, 'ALTER TABLE dbo.mirror2 DROP COLUMN total')
      const got = await bulkIn(obj(DB, 'table', 'mirror2', 'dbo'), out, format, {
        fields: ['id', 'nv', 'f', 'r', 'vb', 'dt', 'geo'],
        options: { header: format === 'csv' ? 'true' : 'false' },
      })
      expect(got).toEqual({ records: 3, skipped: 0 })
      const cmp = 'SELECT id, nv, f, r, vb, dt, CONVERT(varbinary(max), geo) FROM dbo.mirror'
      expect(await adminRows(DB, `${cmp} EXCEPT ${cmp.replace('mirror', 'mirror2')}`), format).toEqual([])
      expect(await adminRows(DB, `${cmp.replace('mirror', 'mirror2')} EXCEPT ${cmp}`), format).toEqual([])
    }
  })

  it('stores nothing when a record is already there, or passes over it', async () => {
    const csv = 'id,nv\n100,a\n1,dup\n101,b\n'
    await expect(
      bulkIn(obj(DB, 'table', 'mirror', 'dbo'), csv, 'csv', { fields: ['id', 'nv'] }),
    ).rejects.toThrow(/PRIMARY KEY/)
    expect(await adminRows(DB, 'SELECT COUNT(*) FROM dbo.mirror WHERE id >= 100')).toEqual([['0']])
    expect(
      await bulkIn(obj(DB, 'table', 'mirror', 'dbo'), csv, 'csv', {
        fields: ['id', 'nv'],
        onConflict: 'skip',
      }),
    ).toEqual({
      records: 2,
      skipped: 1,
    })
    // a column of the file passed over
    expect(
      await bulkIn(obj(DB, 'table', 'mirror', 'dbo'), 'x,nv\nignored,c\n', 'csv', { fields: [null, 'nv'] }),
    ).toEqual({
      records: 1,
      skipped: 0,
    })
    expect(await adminRows(DB, "SELECT COUNT(*) FROM dbo.mirror WHERE nv = N'c'")).toEqual([['1']])
  })

  it('writes the result of a query, and only of one that reads', async () => {
    const out = await bulkOut(
      {
        query: {
          language: 'sql:mssql',
          text: "SELECT 1 AS a, N'x' AS b, CAST(0.1 AS real) AS r, CAST(1 AS bit) AS t",
        },
      },
      'csv',
    )
    expect(out).toBe('a,b,r,t\n1,x,0.1,1\n')
    await expect(
      bulkOut({ query: { language: 'sql:mssql', text: 'DELETE dbo.mirror' } }, 'csv'),
    ).rejects.toThrow(/single SELECT/)
    await expect(
      bulkOut({ query: { language: 'sql:mssql', text: 'SELECT 1; DELETE dbo.mirror' } }, 'csv'),
    ).rejects.toThrow(/single SELECT/)
  })

  it('refuses a malformed file and reports its line', async () => {
    await expect(
      bulkIn(obj(DB, 'table', 'mirror', 'dbo'), 'nv\n"open\n', 'csv', { fields: ['nv'] }),
    ).rejects.toThrow(/Line 3: A quoted value is not closed/)
    await expect(
      bulkIn(obj(DB, 'table', 'mirror', 'dbo'), 'nv\na,b\n', 'csv', { fields: ['nv'] }),
    ).rejects.toThrow(/Line 2 has 2 values/)
  })
})
