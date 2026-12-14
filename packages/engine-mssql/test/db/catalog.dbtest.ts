/** The catalogue beyond what the conformance suite asks: every kind of object a schema holds. */
import { type ObjectRef, ref } from '@bettermyadmin/engine-api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { admin, dropDatabase, freshDatabase, harness, named } from './support.ts'

const DB = named('catalog')
const OTHER = named('catalog_other')
const h = harness(DB)
const { catalog } = h.engine
const dbRef = ref(1, ['database', DB])
const shop = ref(1, ['database', DB], ['schema', 'shop'])
const obj = (kind: string, name: string, schema = 'shop'): ObjectRef =>
  ref(1, ['database', DB], ['schema', schema], [kind, name])
const all = { pos: 0, limit: 500 }

beforeAll(async () => {
  await freshDatabase(DB)
  await freshDatabase(OTHER)
  await admin(OTHER, 'CREATE TABLE dbo.remote (id int PRIMARY KEY)')
  await admin(
    DB,
    'CREATE SCHEMA shop',
    'CREATE SCHEMA [odd ]] name]',
    'CREATE TYPE shop.phone FROM varchar(20) NOT NULL',
    'CREATE TYPE shop.amount FROM decimal(12,2)',
    'CREATE TYPE shop.id_list AS TABLE (id int PRIMARY KEY)',
    `CREATE TABLE shop.customer (
       id int IDENTITY(10, 5) NOT NULL CONSTRAINT pk_customer PRIMARY KEY,
       email nvarchar(200) NOT NULL CONSTRAINT uq_customer_email UNIQUE,
       phone shop.phone NULL,
       name nvarchar(100) COLLATE Latin1_General_100_CI_AS NOT NULL CONSTRAINT df_name DEFAULT (N'unknown'),
       initial AS (LEFT(name, 1)),
       name_upper AS (UPPER(name)) PERSISTED,
       rv rowversion,
       created datetime2(3) NOT NULL DEFAULT (SYSUTCDATETIME()),
       CONSTRAINT ck_email CHECK (email LIKE '%@%')
     )`,
    `CREATE TABLE shop.[order] (
       id bigint NOT NULL,
       line smallint NOT NULL,
       customer_id int NOT NULL CONSTRAINT fk_order_customer REFERENCES shop.customer (id) ON DELETE CASCADE ON UPDATE NO ACTION,
       total shop.amount NULL,
       note xml NULL,
       CONSTRAINT pk_order PRIMARY KEY NONCLUSTERED (id, line)
     )`,
    'CREATE CLUSTERED INDEX ix_order_customer ON shop.[order] (customer_id)',
    'CREATE INDEX ix_order_total ON shop.[order] (total DESC) INCLUDE (line) WHERE total IS NOT NULL',
    'CREATE TABLE shop.heap (a int NULL, b nvarchar(max) NULL)',
    'CREATE VIEW shop.big_orders AS SELECT o.id, o.line, o.total FROM shop.[order] AS o WHERE o.total > 100',
    'CREATE PROCEDURE shop.add_customer @email nvarchar(200) AS INSERT shop.customer (email) VALUES (@email)',
    'CREATE FUNCTION shop.total_of (@customer int) RETURNS decimal(12,2) AS BEGIN RETURN (SELECT SUM(total) FROM shop.[order] WHERE customer_id = @customer) END',
    'CREATE FUNCTION shop.orders_of (@customer int) RETURNS TABLE AS RETURN (SELECT id, line FROM shop.[order] WHERE customer_id = @customer)',
    `CREATE TRIGGER shop.customer_audit ON shop.customer AFTER INSERT, UPDATE AS
     BEGIN
       SET NOCOUNT ON
     END`,
    'CREATE TRIGGER shop.big_orders_insert ON shop.big_orders INSTEAD OF INSERT AS BEGIN SET NOCOUNT ON END',
    'DISABLE TRIGGER shop.customer_audit ON shop.customer',
    'CREATE TRIGGER guard_drops ON DATABASE FOR DROP_TABLE AS BEGIN SET NOCOUNT ON END',
    'DISABLE TRIGGER guard_drops ON DATABASE',
    'CREATE SYNONYM shop.clients FOR shop.customer',
    'CREATE SYNONYM shop.new_client FOR shop.add_customer',
    `CREATE SYNONYM shop.far FOR ${OTHER}.dbo.remote`,
    'CREATE SYNONYM shop.nowhere FOR shop.does_not_exist',
    'CREATE SYNONYM shop.linked FOR some_server.db.dbo.t',
    "EXEC sys.sp_addextendedproperty N'MS_Description', N'People who buy', N'SCHEMA', N'shop', N'TABLE', N'customer'",
    "EXEC sys.sp_addextendedproperty N'MS_Description', N'Where to write', N'SCHEMA', N'shop', N'TABLE', N'customer', N'COLUMN', N'email'",
    "INSERT shop.customer (email) VALUES (N'a@x'), (N'b@x'), (N'c@x')",
  )
})
afterAll(async () => {
  await h.close()
  await dropDatabase(DB)
  await dropDatabase(OTHER)
})

const labels = (nodes: { kind: string; label: string }[]) => nodes.map((n) => `${n.kind} ${n.label}`)

describe('children', () => {
  it('lists the schemas of a database, then the triggers on the database', async () => {
    await h.using(async (s) => {
      const nodes = await catalog.children(s, dbRef, all)
      expect(labels(nodes)).toEqual(['schema dbo', 'schema odd ] name', 'schema shop', 'trigger guard_drops'])
      expect(nodes[1]?.ref).toEqual(ref(1, ['database', DB], ['schema', 'odd ] name']))
      expect(nodes[3]).toMatchObject({
        ref: ref(1, ['database', DB], ['trigger', 'guard_drops']),
        hasChildren: false,
      })
      expect(labels(await catalog.children(s, dbRef, { ...all, kinds: ['trigger'] }))).toEqual([
        'trigger guard_drops',
      ])
      expect(labels(await catalog.children(s, dbRef, { ...all, search: 'ho' }))).toEqual(['schema shop'])
      // the schemas of the fixed roles and of the system are not offered
      const names = nodes.map((n) => n.label)
      for (const hidden of ['sys', 'INFORMATION_SCHEMA', 'guest', 'db_owner', 'db_datareader']) {
        expect(names).not.toContain(hidden)
      }
    })
  })

  it('lists the databases the login can open, with their facts', async () => {
    await h.using(async (s) => {
      const nodes = await catalog.children(s, null, { ...all, facts: true })
      const mine = nodes.find((n) => n.label === DB)
      expect(mine).toMatchObject({ kind: 'database', hasChildren: true, facts: { owner: 'sa' } })
      expect(mine?.facts?.collation).toMatch(/_/)
      expect(nodes.map((n) => n.label)).toEqual(expect.arrayContaining(['master', 'tempdb', OTHER]))
      expect(labels(await catalog.children(s, null, { ...all, search: OTHER }))).toEqual([
        `database ${OTHER}`,
      ])
    })
  })

  it('groups the objects of a schema by kind, with how many', async () => {
    await h.using(async (s) => {
      const groups = await catalog.children(s, shop, { ...all, grouped: true })
      expect(groups.map((g) => [g.label, g.group?.kinds, g.group?.count])).toEqual([
        ['Tables', ['table'], 3],
        ['Views', ['view'], 1],
        ['Procedures', ['procedure'], 1],
        ['Functions', ['function'], 2],
        ['Triggers', ['trigger'], 2],
        ['Synonyms', ['synonym'], 5],
        ['Types', ['type'], 3],
      ])
      for (const g of groups) expect(g).toMatchObject({ kind: 'group', ref: shop, hasChildren: true })
      expect(
        await catalog.children(s, ref(1, ['database', DB], ['schema', 'odd ] name']), {
          ...all,
          grouped: true,
        }),
      ).toEqual([])
    })
  })

  it('lists every kind of object by name, and one kind when asked', async () => {
    await h.using(async (s) => {
      expect(labels(await catalog.children(s, shop, all))).toEqual([
        'procedure add_customer',
        'type amount',
        'view big_orders',
        'trigger big_orders_insert',
        'synonym clients',
        'table customer',
        'trigger customer_audit',
        'synonym far',
        'table heap',
        'type id_list',
        'synonym linked',
        'synonym new_client',
        'synonym nowhere',
        'table order',
        'function orders_of',
        'type phone',
        'function total_of',
      ])
      expect(labels(await catalog.children(s, shop, { ...all, kinds: ['function', 'procedure'] }))).toEqual([
        'procedure add_customer',
        'function orders_of',
        'function total_of',
      ])
      expect(labels(await catalog.children(s, shop, { pos: 2, limit: 2, kinds: ['table'] }))).toEqual([
        'table order',
      ])
      expect(labels(await catalog.children(s, shop, { ...all, search: 'order' }))).toEqual([
        'view big_orders',
        'trigger big_orders_insert',
        'table order',
        'function orders_of',
      ])
      // the search text is text: what LIKE reads as a pattern finds nothing here
      expect(await catalog.children(s, shop, { ...all, search: '%' })).toEqual([])
      const tables = await catalog.children(s, shop, { ...all, kinds: ['table', 'view'], facts: true })
      expect(tables.map((t) => [t.label, t.features, t.facts])).toEqual([
        ['big_orders', ['browse'], { comment: null }],
        ['customer', ['browse'], { comment: 'People who buy', rows: 3 }],
        ['heap', ['browse'], { comment: null, rows: 0 }],
        ['order', ['browse'], { comment: null, rows: 0 }],
      ])
    })
  })

  it('says what a synonym stands for when it is an object of this database', async () => {
    await h.using(async (s) => {
      const synonyms = await catalog.children(s, shop, { ...all, kinds: ['synonym'] })
      expect(synonyms.map((n) => [n.label, n.target, n.features])).toEqual([
        ['clients', obj('table', 'customer'), ['browse']],
        // another database: the server does not say what kind of object it is from here
        ['far', null, []],
        ['linked', null, []],
        ['new_client', obj('procedure', 'add_customer'), []],
        ['nowhere', null, []],
      ])
    })
  })
})

describe('exists and resolveContainer', () => {
  it('knows what is there, by kind', async () => {
    await h.using(async (s) => {
      for (const r of [
        dbRef,
        shop,
        obj('table', 'customer'),
        obj('table', 'order'),
        obj('view', 'big_orders'),
        obj('procedure', 'add_customer'),
        obj('function', 'orders_of'),
        obj('trigger', 'customer_audit'),
        obj('synonym', 'clients'),
        obj('type', 'phone'),
        obj('type', 'id_list'),
      ]) {
        expect(await catalog.exists(s, r), JSON.stringify(r.path)).toBe(true)
      }
      for (const r of [
        ref(1, ['database', 'bma_no_such_db']),
        ref(1, ['database', DB], ['schema', 'nope']),
        obj('table', 'nope'),
        obj('view', 'customer'),
        obj('table', 'big_orders'),
        obj('table', 'customer', 'dbo'),
        obj('type', 'customer'),
        obj('function', 'add_customer'),
      ]) {
        expect(await catalog.exists(s, r), JSON.stringify(r.path)).toBe(false)
      }
    })
  })

  it('finds the container of a name', async () => {
    await h.using(async (s) => {
      expect(await catalog.resolveContainer?.(s, shop, 'customer')).toEqual(obj('table', 'customer'))
      expect(await catalog.resolveContainer?.(s, shop, 'big_orders')).toEqual(obj('view', 'big_orders'))
      expect(await catalog.resolveContainer?.(s, shop, 'add_customer')).toBeNull()
      expect(await catalog.resolveContainer?.(s, shop, 'nope')).toBeNull()
    })
  })
})

describe('describe', () => {
  it('gives the columns of a table as they were declared', async () => {
    await h.using(async (s) => {
      const d = await catalog.describe(s, obj('table', 'customer'))
      expect(d).toMatchObject({
        kind: 'table',
        provenance: 'declared',
        comment: 'People who buy',
        // what the login may do with its rows
        features: ['browse', 'insert', 'update', 'delete', 'alter', 'rename', 'drop', 'comment'],
      })
      expect(d.rowEstimate).toEqual({ value: 3, quality: 'estimated' })
      const f = Object.fromEntries(d.fields.map((x) => [x.path[0], x]))
      expect(d.fields.map((x) => x.path[0])).toEqual([
        'id',
        'email',
        'phone',
        'name',
        'initial',
        'name_upper',
        'rv',
        'created',
      ])
      expect(f.id).toMatchObject({
        nativeType: 'int',
        rep: 'integer',
        nullable: false,
        identity: 'on-request',
        generated: false,
      })
      expect(f.email).toMatchObject({
        nativeType: 'nvarchar(200)',
        nullable: false,
        comment: 'Where to write',
        identity: null,
      })
      expect(f.phone).toMatchObject({
        nativeType: 'shop.phone',
        rep: 'text',
        nullable: true,
        typeRef: obj('type', 'phone'),
        native: { baseType: 'varchar(20)' },
      })
      expect(f.email?.typeRef).toBeUndefined()
      expect(f.name).toMatchObject({
        default: "(N'unknown')",
        native: { collation: 'Latin1_General_100_CI_AS' },
      })
      expect(f.initial).toMatchObject({
        generated: true,
        generatedKind: 'virtual',
        generationExpression: '(left([name],(1)))',
        nativeType: 'nvarchar(1)',
      })
      expect(f.name_upper).toMatchObject({ generated: true, generatedKind: 'stored' })
      expect(f.rv).toMatchObject({
        nativeType: 'rowversion',
        rep: 'bytes',
        generated: true,
        native: { rowversion: true },
      })
      expect(f.created).toMatchObject({
        nativeType: 'datetime2(3)',
        rep: 'timestamp',
        default: '(sysutcdatetime())',
      })
    })
  })

  it('gives keys, indexes, checks and triggers', async () => {
    await h.using(async (s) => {
      const c = await catalog.describe(s, obj('table', 'customer'))
      expect(c.keys).toEqual([
        { name: 'pk_customer', primary: true, fields: [['id']] },
        { name: 'uq_customer_email', primary: false, fields: [['email']] },
      ])
      expect(c.checks).toEqual([{ name: 'ck_email', expression: "([email] like '%@%')" }])
      expect(c.triggers).toHaveLength(1)
      expect(c.triggers?.[0]).toMatchObject({
        name: 'customer_audit',
        timing: 'after',
        events: ['insert', 'update'],
        forEachRow: false,
        enabled: false,
      })
      expect(c.triggers?.[0]?.definition).toMatch(/^CREATE TRIGGER shop\.customer_audit[\s\S]*END$/)

      const o = await catalog.describe(s, obj('table', 'order'))
      expect(o.keys).toEqual([{ name: 'pk_order', primary: true, fields: [['id'], ['line']] }])
      expect(o.indexes.map((i) => [i.name, i.unique, i.method, i.fields])).toEqual([
        ['ix_order_customer', false, 'clustered', [['customer_id']]],
        ['pk_order', true, 'nonclustered', [['id'], ['line']]],
        ['ix_order_total', false, 'nonclustered', [['total']]],
      ])
      expect(o.indexes[2]?.native).toMatchObject({
        filter: '([total] IS NOT NULL)',
        included: ['line'],
        descending: ['total'],
        primaryKey: false,
      })
      expect(o.fields.find((x) => x.path[0] === 'total')).toMatchObject({
        nativeType: 'shop.amount',
        rep: 'decimal',
        typeRef: obj('type', 'amount'),
        native: { baseType: 'decimal(12,2)' },
      })

      const heap = await catalog.describe(s, obj('table', 'heap'))
      expect(heap.keys).toEqual([])
      expect(heap.indexes).toEqual([])
    })
  })

  it('gives a foreign key from both of its ends', async () => {
    await h.using(async (s) => {
      const relation = {
        name: 'fk_order_customer',
        fields: [['customer_id']],
        target: obj('table', 'customer'),
        targetFields: [['id']],
        onUpdate: 'NO ACTION',
        onDelete: 'CASCADE',
        source: obj('table', 'order'),
      }
      const o = await catalog.describe(s, obj('table', 'order'))
      expect(o.relations).toHaveLength(1)
      expect(o.relations[0]).toMatchObject(relation)
      expect(o.referencedBy).toEqual([])
      const c = await catalog.describe(s, obj('table', 'customer'))
      expect(c.relations).toEqual([])
      expect(c.referencedBy).toHaveLength(1)
      expect(c.referencedBy[0]).toMatchObject(relation)
    })
  })

  it('offers the changes of rows the login is allowed', async () => {
    await admin(
      DB,
      'CREATE USER bma_reader WITHOUT LOGIN',
      'GRANT SELECT, VIEW DEFINITION ON SCHEMA::shop TO bma_reader',
      'GRANT UPDATE ON shop.customer TO bma_reader',
    )
    try {
      await h.using(async (s) => {
        await s.rows("EXECUTE AS USER = 'bma_reader'")
        try {
          expect((await catalog.describe(s, obj('table', 'customer'))).features).toEqual(['browse', 'update'])
          expect((await catalog.describe(s, obj('table', 'heap'))).features).toEqual(['browse'])
        } finally {
          await s.rows('REVERT')
        }
      })
    } finally {
      await admin(DB, 'DROP USER bma_reader')
    }
  })

  it('describes a view by its columns and its INSTEAD OF trigger', async () => {
    await h.using(async (s) => {
      const v = await catalog.describe(s, obj('view', 'big_orders'))
      expect(v).toMatchObject({
        kind: 'view',
        keys: [],
        indexes: [],
        rowEstimate: null,
        features: ['browse', 'alter', 'rename', 'drop', 'comment'],
      })
      expect(v.fields.map((x) => [x.path[0], x.nativeType])).toEqual([
        ['id', 'bigint'],
        ['line', 'smallint'],
        ['total', 'shop.amount'],
      ])
      expect(v.triggers?.[0]).toMatchObject({
        name: 'big_orders_insert',
        timing: 'instead of',
        events: ['insert'],
        enabled: true,
      })
    })
  })

  it('answers not-found for what is not a table or a view', async () => {
    await h.using(async (s) => {
      for (const r of [obj('table', 'nope'), obj('procedure', 'add_customer'), obj('view', 'customer')]) {
        const e = await catalog.describe(s, r).then(
          () => null,
          (x) => h.engine.connector.normaliseError(x),
        )
        expect(e, JSON.stringify(r.path)).toMatchObject({ kind: 'not-found' })
      }
    })
  })

  it('reads another database from a session of this one', async () => {
    await h.using(async (s) => {
      const remote = ref(1, ['database', OTHER], ['schema', 'dbo'], ['table', 'remote'])
      expect(await catalog.exists(s, remote)).toBe(true)
      const d = await catalog.describe(s, remote)
      expect(d.keys).toMatchObject([{ primary: true, fields: [['id']] }])
      expect(labels(await catalog.children(s, ref(1, ['database', OTHER], ['schema', 'dbo']), all))).toEqual([
        'table remote',
      ])
    })
  })
})

describe('search and completion', () => {
  it('searches a schema, or every schema of a database', async () => {
    await h.using(async (s) => {
      await admin(DB, 'CREATE TABLE dbo.order_archive (id int)')
      try {
        expect(labels(await catalog.search(s, shop, { text: 'order', limit: 50 }))).toEqual([
          'view big_orders',
          'trigger big_orders_insert',
          'table order',
          'function orders_of',
        ])
        const everywhere = await catalog.search(s, dbRef, { text: 'order', limit: 50 })
        expect(labels(everywhere)).toEqual([
          'view big_orders',
          'trigger big_orders_insert',
          'table order',
          'table order_archive',
          'function orders_of',
        ])
        expect(everywhere[3]?.ref).toEqual(obj('table', 'order_archive', 'dbo'))
        expect(everywhere[2]?.ref).toEqual(obj('table', 'order'))
        expect(
          labels(await catalog.search(s, dbRef, { text: 'order', limit: 50, kinds: ['table'] })),
        ).toEqual(['table order', 'table order_archive'])
        expect(labels(await catalog.search(s, dbRef, { text: 'order', limit: 2, pos: 1 }))).toEqual([
          'trigger big_orders_insert',
          'table order',
        ])
        expect(await catalog.search(s, dbRef, { text: 'no such thing', limit: 50 })).toEqual([])
      } finally {
        await admin(DB, 'DROP TABLE dbo.order_archive')
      }
    })
  })

  it('gives the tables and views of a schema with their columns for completion', async () => {
    await h.using(async (s) => {
      const c = await catalog.completion(s, shop)
      expect(c.containers.map((x) => [x.kind, x.ref.path.at(-1)?.name, x.fields])).toEqual([
        ['view', 'big_orders', ['id', 'line', 'total']],
        ['table', 'customer', ['id', 'email', 'phone', 'name', 'initial', 'name_upper', 'rv', 'created']],
        ['table', 'heap', ['a', 'b']],
        ['table', 'order', ['id', 'line', 'customer_id', 'total', 'note']],
      ])
    })
  })

  it('gives those of every schema of a database, each under its schema', async () => {
    await h.using(async (s) => {
      await admin(DB, 'CREATE TABLE dbo.ledger (id int, amount money)')
      try {
        const c = await catalog.completion(s, dbRef)
        const named = c.containers.map((x) =>
          x.ref.path
            .map((p) => p.name)
            .slice(1)
            .join('.'),
        )
        expect(named).toEqual(['dbo.ledger', 'shop.big_orders', 'shop.customer', 'shop.heap', 'shop.order'])
        expect(c.containers[0]).toMatchObject({ kind: 'table', fields: ['id', 'amount'] })
        expect(c.containers[0]?.ref).toEqual(obj('table', 'ledger', 'dbo'))
      } finally {
        await admin(DB, 'DROP TABLE dbo.ledger')
      }
    })
  })
})

describe('types', () => {
  it('describes an alias type by the type under it', async () => {
    await h.using(async (s) => {
      const phone = await h.engine.types.describe(s, shop, 'shop.phone')
      const base = await h.engine.types.describe(s, shop, 'varchar(20)')
      expect(phone).toMatchObject({ nativeType: 'shop.phone', rep: 'text', editor: base.editor })
      expect(phone.operators).toEqual(base.operators)
      expect((await h.engine.types.describe(s, shop, 'shop.amount')).rep).toBe('decimal')
      // a name that is no type of the database is not guessed at
      expect((await h.engine.types.describe(s, shop, 'shop.nope')).rep).toBe('opaque')
      const groups = await h.engine.types.list(s, shop)
      expect(groups.flatMap((g) => g.types.map((t) => t.nativeType))).toEqual(
        expect.arrayContaining(['int', 'nvarchar', 'datetime2', 'uniqueidentifier', 'xml']),
      )
    })
  })
})
