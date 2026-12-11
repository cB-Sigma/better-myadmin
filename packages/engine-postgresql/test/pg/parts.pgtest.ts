import { type Cell, type ObjectRef, ref } from '@bettermyadmin/engine-api'
import type { DdlPort, Session } from '@bettermyadmin/engine-api/server'
import pgDriver from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import { indexParts } from '../../src/server/objects/kinds.ts'
import { putTogether, takeApart } from '../../src/server/objects/parts/index.ts'
import { lossless } from '../../src/server/objects/parts/sqltext.ts'
import { HOST, PORT, SUPER, admin, dbScope, dropDatabase, freshDatabase, named, request } from './support.ts'

// Definitions as forms: what a page sends as parts, the engine writes as a definition, and what
// the server prints, the engine takes apart again — over a database of this suite, and over every
// definition of the server's own `regression` database where there is one (tests/pg builds it).

const DB = named('parts')
const engine = createPostgresqlEngine()
const ddl = engine.feature('ddl') as DdlPort
const at = (...path: [string, string][]): ObjectRef => ref(1, ['database', DB], ['schema', 'app'], ...path)
/** Parts as the value of a field: what a page sends. */
const cell = (v: unknown): Cell =>
  Array.isArray(v)
    ? { list: v.map(cell) }
    : v !== null && typeof v === 'object'
      ? { map: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cell(x)])) }
      : String(v)

let s: Session
const one = async (text: string): Promise<string | null> => {
  let out: string | null = null
  for await (const item of s.execute({ language: 'sql:postgresql', text })) {
    if (item.kind === 'rows' && item.rows[0]) out = item.rows[0][0] as string | null
  }
  return out
}

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    DB,
    `CREATE SCHEMA app;
     CREATE TABLE app."Customer" (id integer PRIMARY KEY, region text);
     CREATE TABLE app.orders (id integer, customer integer, qty integer, note text)`,
  )
  s = await engine.connector.open(request(dbScope(DB)))
})
afterAll(async () => {
  s.release()
  await engine.connector.closeAll()
  await dropDatabase(DB)
})

describe('definitions as the parts of a form', () => {
  it('says which fields have parts', () => {
    const kinds = ddl.kinds(s)
    const parts = (kind: string, field: string) =>
      kinds.find((k) => k.kind === kind)?.properties.find((p) => p.name === field)?.parts
    expect(parts('constraint', 'definition')?.shape).toBe('constraint')
    expect(parts('index', 'columns')?.shape).toBe('index-key')
    expect(parts('function', 'definition')?.shape).toBe('routine')
    expect(parts('constraint', 'definition')?.blank.foreign).toMatchObject({
      type: 'foreign',
      onDelete: 'none',
    })
    expect(parts('table', 'name')).toBeUndefined()
  })

  it('creates a foreign key from parts and reads it back as the same parts', async () => {
    const parts = {
      type: 'foreign',
      columns: ['customer'],
      refSchema: 'app',
      refTable: 'Customer',
      refColumns: ['id'],
      matchFull: false,
      onUpdate: 'none',
      onDelete: 'cascade',
      deferrable: 'deferred',
      notValid: false,
    }
    const r = at(['table', 'orders'], ['constraint', 'orders_customer'])
    const change = {
      ref: r,
      before: null,
      after: { kind: 'constraint', values: { name: 'orders_customer', definition: cell(parts) } },
    }
    const script = await ddl.script(s, change)
    expect(script.map((q) => q.text).join('\n')).toContain(
      'FOREIGN KEY (customer) REFERENCES app."Customer"(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED',
    )
    await ddl.apply(s, change)
    const read = await ddl.properties(s, r)
    expect(typeof read.values.definition).toBe('string')
    expect(await ddl.takeApart?.(s, 'constraint', 'definition', read.values.definition as string)).toEqual(
      parts,
    )
    // the same parts again change nothing
    const again = await ddl.script(s, {
      ref: r,
      before: read,
      after: { kind: 'constraint', values: { ...read.values, definition: cell(parts) } },
    })
    expect(again).toEqual([])
  })

  it('refuses parts that are not enough, and parts of a field that has none', async () => {
    const r = at(['table', 'orders'], ['constraint', 'k'])
    await expect(
      ddl.script(s, {
        ref: r,
        before: null,
        after: {
          kind: 'constraint',
          values: { name: 'k', definition: cell({ type: 'unique', columns: [] }) },
        },
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining('at least one column') })
    await expect(ddl.putTogether?.(s, 'table', 'name', {})).rejects.toBeDefined()
    expect(await ddl.takeApart?.(s, 'constraint', 'definition', 'EXCLUDE USING gist (c WITH &&)')).toBeNull()
  })

  it('creates an index whose key is rows', async () => {
    const r = at(['table', 'orders'], ['index', 'orders_by_note'])
    const key = {
      columns: [{ expression: 'lower(note)', descending: true, nulls: 'last' }, { expression: 'id' }],
    }
    await ddl.apply(s, {
      ref: r,
      before: null,
      after: { kind: 'index', values: { name: 'orders_by_note', columns: cell(key) } },
    })
    const read = await ddl.properties(s, r)
    expect(read.values.columns).toBe('lower(note) DESC NULLS LAST, id')
    expect(await ddl.takeApart?.(s, 'index', 'columns', read.values.columns as string)).toEqual({
      columns: [
        { expression: 'lower(note)', descending: true, nulls: 'last' },
        { expression: 'id', descending: false, nulls: '' },
      ],
    })
  })

  it('names a new routine itself: by the form, with the arguments that identify it', async () => {
    const kinds = ddl.kinds(s)
    const blank = kinds.find((k) => k.kind === 'function')?.properties.find((p) => p.name === 'definition')
      ?.parts?.blank.function
    expect(blank).toBeDefined()
    const parts = {
      ...blank,
      // whatever the page thought the name was, the engine writes the one of the form
      name: 'elsewhere.other',
      args: [
        { mode: 'in', name: 'a', type: 'integer', default: '' },
        { mode: 'out', name: 'doubled', type: 'integer', default: '' },
        { mode: '', name: 'by', type: 'integer', default: '2' },
      ],
      returns: 'integer',
      body: ' SELECT a * by ',
    }
    // the reference of a routine that does not exist yet is its name alone
    const fresh = at(['function', 'Twice'])
    await ddl.apply(s, {
      ref: fresh,
      before: null,
      after: { kind: 'function', values: { name: 'Twice', definition: cell(parts) } },
    })
    expect(await one(`SELECT app."Twice"(4)::text`)).toBe('8')
    const listed = await ddl.list(s, at(), 'function')
    const made = listed.find((o) => o.label.startsWith('Twice('))
    expect(made).toBeDefined()
    // found under the name the server prints, and under the one the definition wrote
    const read = await ddl.properties(s, made?.ref as ObjectRef)
    expect(read.kind).toBe('function')
    expect(made?.label).toBe('Twice(a integer, OUT doubled integer, by integer)')
    for (const leaf of ['Twice(IN a integer, OUT doubled integer, by integer)', 'Twice'])
      expect((await ddl.properties(s, at(['function', leaf]))).values.definition).toBe(read.values.definition)
    // a second routine of the name: the name alone no longer says which
    await ddl.apply(s, {
      ref: at(['function', 'Twice']),
      before: null,
      after: {
        kind: 'function',
        values: { name: 'Twice', definition: cell({ ...blank, args: [{ name: 't', type: 'text' }] }) },
      },
    })
    await expect(ddl.properties(s, at(['function', 'Twice']))).rejects.toThrow('There is no function "Twice"')
    expect((await ddl.list(s, at(), 'function')).map((o) => o.label)).toContain('Twice(t text)')
    const back = await ddl.takeApart?.(s, 'function', 'definition', read.values.definition as string)
    expect(back).toMatchObject({ name: 'app."Twice"', returns: 'integer', language: 'sql' })
    expect((await ddl.putTogether?.(s, 'function', 'definition', back ?? {}))?.trim()).toBe(
      String(read.values.definition).trim(),
    )
  })
})

// ── every definition of the server's own regression database ──────────────────────────────────

const client = (database: string) =>
  new pgDriver.Client({ host: HOST, port: PORT, user: SUPER.user, password: SUPER.password, database })

async function regression(): Promise<Record<'constraints' | 'indexes' | 'routines', string[]> | null> {
  const probe = client('postgres')
  await probe.connect()
  const there = await probe.query(`SELECT 1 FROM pg_database WHERE datname = 'regression'`)
  await probe.end()
  if (there.rowCount === 0) return null
  const c = client('regression')
  await c.connect()
  try {
    const column = async (text: string) => (await c.query(text)).rows.map((r) => String(r.d))
    const mine = `n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'`
    return {
      constraints: await column(
        `SELECT pg_get_constraintdef(c.oid) AS d FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
          WHERE ${mine} AND c.contype IN ('p', 'u', 'c', 'f') ORDER BY c.oid`,
      ),
      indexes: await column(
        `SELECT pg_get_indexdef(i.indexrelid) AS d FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${mine} ORDER BY i.indexrelid`,
      ),
      routines: await column(
        `SELECT pg_get_functiondef(p.oid) AS d FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE ${mine} AND p.prokind IN ('f', 'p') ORDER BY p.oid`,
      ),
    }
  } finally {
    await c.end()
  }
}

describe('the definitions of the regression database', () => {
  it('are taken apart and written back the same', { timeout: 120_000 }, async (ctx) => {
    const defs = await regression()
    if (defs === null) return ctx.skip()
    const major = Number((await one('SHOW server_version_num')) ?? 0) / 10000
    const count = { constraints: 0, indexes: 0, routines: 0 }
    for (const def of defs.constraints) {
      const parts = takeApart('constraint', def)
      if (parts === null) continue
      count.constraints++
      expect(lossless(def, putTogether('constraint', parts))).toBe(true)
      // and through what a page would send
      expect(takeApart('constraint', putTogether('constraint', JSON.parse(JSON.stringify(parts))))).toEqual(
        parts,
      )
    }
    const keys = defs.indexes.map((d) => indexParts(d).columns)
    for (const key of keys) {
      const parts = takeApart('index-key', key)
      if (parts === null) continue
      count.indexes++
      expect(lossless(key, putTogether('index-key', parts))).toBe(true)
    }
    for (const def of defs.routines) {
      const parts = takeApart('routine', def)
      if (parts === null) continue
      count.routines++
      expect(putTogether('routine', parts)).toBe(def)
    }
    console.log(
      `definitions as parts on PostgreSQL ${Math.floor(major)}: constraints ${count.constraints}/${defs.constraints.length}, index keys ${count.indexes}/${keys.length}, routines ${count.routines}/${defs.routines.length}`,
    )
    // not below what the forms read before the engine did the reading (19: 357/378, 223/223,
    // 271/272; 15: 316/316, 215/215, 264/265)
    expect(count.constraints).toBe(defs.constraints.length)
    expect(count.indexes).toBe(keys.length)
    expect(defs.routines.length - count.routines).toBeLessThanOrEqual(1)
  })
})
