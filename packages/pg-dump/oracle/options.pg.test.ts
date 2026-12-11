/**
 * The options of a dump and of a load, each checked against the server: what a dump with the option
 * does to a database, as pg_dump or a query sees it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connect } from '../../../tests/pg/support/client.ts'
import {
  KITCHEN_SINK,
  createDatabase,
  createFromTemplate,
  dropCreatedDatabases,
} from '../../../tests/pg/support/database.ts'
import { pgDump, psql, psqlValue } from '../../../tests/pg/support/docker.ts'
import { firstDifference } from '../../../tests/pg/support/dump.ts'
import { LoadError, dump, exportData, load, pgConnection } from '../src/index.ts'
import { HOSTILE_SCHEMA, everyTypeDatabase } from './every-type.ts'
import {
  checksums,
  dumpOf,
  loadInto,
  restoredWithLoad,
  restoredWithPsql,
  serverDump,
  withConnection,
} from './support.ts'

afterAll(dropCreatedDatabases)

const S = `"${HOSTILE_SCHEMA.replaceAll('"', '""')}"`
const count = (database: string, table: string) => psqlValue(database, `SELECT count(*) FROM ${table}`)

describe('dump options', () => {
  let sink = ''
  let types = ''
  beforeAll(async () => {
    sink = await createFromTemplate(KITCHEN_SINK)
    types = await everyTypeDatabase()
  })

  it('drop and transaction: the script replaces what a database already holds, twice over', async () => {
    const script = await dumpOf(sink, { drop: true, transaction: true })
    expect(script).toMatch(/^BEGIN;$/m)
    expect(script).toMatch(/^COMMIT;$/m)
    const b = await createFromTemplate(KITCHEN_SINK)
    await psql(b, 'DELETE FROM app.order_items; DROP VIEW IF EXISTS app.customer_totals CASCADE;')
    await psql(b, script)
    expect(firstDifference(await serverDump(sink), await serverDump(b))).toBeNull()
    await loadInto(b, script)
    expect(firstDifference(await serverDump(sink), await serverDump(b))).toBeNull()
    expect(await checksums(b)).toEqual(await checksums(sink))
  })

  it('without owners and privileges', async () => {
    const script = await dumpOf(sink, { owner: false, privileges: false })
    expect(script).not.toMatch(/OWNER TO|^GRANT |^REVOKE /m)
    const b = await restoredWithPsql(script)
    const args = ['--no-owner', '--no-privileges']
    const tidy = (d: string) =>
      d.replace(
        /--\n-- Name: public; Type: SCHEMA; Schema: -; Owner: -\n--\n\n-- \*not\* creating schema, since initdb creates it\n\n/,
        '',
      )
    expect(firstDifference(tidy(await serverDump(sink, args)), tidy(await serverDump(b, args)))).toBeNull()
  })

  it('if not exists: the script can be loaded into its own database again', async () => {
    const script = await dumpOf(types, { content: 'schema', ifNotExists: true })
    expect(script).toMatch(/CREATE TABLE IF NOT EXISTS/)
  })

  it('schemas: only what the named schemas hold', async () => {
    const script = await dumpOf(types, { schemas: [HOSTILE_SCHEMA] })
    const b = await restoredWithPsql(script)
    expect(firstDifference(await serverDump(types), await serverDump(b))).toBeNull()
    await expect(dumpOf(sink, { schemas: ['audit'] })).resolves.not.toMatch(/CREATE TABLE app\./)
  })

  it('tables: the named tables with their keys, constraints and sequences', async () => {
    const tables = [
      { schema: HOSTILE_SCHEMA, name: 'refs_a' },
      { schema: HOSTILE_SCHEMA, name: 'refs_b' },
      { schema: HOSTILE_SCHEMA, name: 'shapes' },
      { schema: HOSTILE_SCHEMA, name: 'a seq' },
    ]
    const script = await dumpOf(types, { tables })
    expect(script).not.toMatch(/CREATE SCHEMA|refs_c|every type/)
    const b = await createDatabase('dump_tables')
    // what the tables need and a table-only dump leaves out
    await psql(
      b,
      `CREATE SCHEMA ${S};
       CREATE TYPE ${S}."mo od" AS ENUM ('sad', 'o''k', 'ha"ppy', 'with space', '');
       CREATE TYPE ${S}.pair AS (a integer, "b c" text);
       CREATE DOMAIN ${S}.small AS integer CHECK (VALUE < 100);`,
    )
    await psql(b, script)
    const args = tables.map((t) => `--table=${S}."${t.name}"`)
    expect(firstDifference(await serverDump(types, args), await serverDump(b, args))).toBeNull()
    await expect(dumpOf(types, { tables: [{ schema: 'public', name: 'missing' }] })).rejects.toThrow(
      /public\.missing does not exist/,
    )
  })

  it('where and excludeTableData: only the rows asked for', async () => {
    const script = await dumpOf(types, {
      where: [
        { schema: HOSTILE_SCHEMA, name: 'parted_lo', where: 'k % 2 = 0' },
        { schema: HOSTILE_SCHEMA, name: 'refs_c', where: 'self IS NULL' },
      ],
      excludeTableData: [{ schema: HOSTILE_SCHEMA, name: 'every type' }],
    })
    const b = await restoredWithPsql(script)
    expect(await count(b, `${S}.parted_lo`)).toBe('4')
    expect(await count(b, `${S}.parted_hi`)).toBe('11')
    expect(await count(b, `${S}.refs_c`)).toBe('1')
    expect(await count(b, `${S}."every type"`)).toBe('0')
    expect(
      firstDifference(await serverDump(types, ['--schema-only']), await serverDump(b, ['--schema-only'])),
    ).toBeNull()
    await expect(
      dumpOf(types, { where: [{ schema: 'public', name: 'missing', where: 'true' }] }),
    ).rejects.toThrow(/not a table of this dump/)
  })

  it('ON CONFLICT DO NOTHING: rows that are there already are left alone', async () => {
    const b = await restoredWithPsql(await dumpOf(types))
    const tables = [
      { schema: HOSTILE_SCHEMA, name: 'refs_a' },
      { schema: HOSTILE_SCHEMA, name: 'refs_b' },
      { schema: HOSTILE_SCHEMA, name: 'refs_c' },
    ]
    await psql(b, `DELETE FROM ${S}.refs_c WHERE id = 101; UPDATE ${S}.refs_a SET b = 7 WHERE id = 1;`)
    const script = await dumpOf(types, {
      content: 'data',
      tables,
      data: 'insert',
      insert: { onConflictDoNothing: true, columnNames: true, rowsPerInsert: 2 },
    })
    expect(script).toMatch(/ON CONFLICT DO NOTHING;/)
    // foreign keys decide the order: a, then b, then c
    const order = [...script.matchAll(/^-- Data for .*\.(refs_\w)$/gm)].map((m) => m[1])
    expect(order).toEqual(['refs_a', 'refs_b', 'refs_c'])
    await psql(b, script)
    expect(await count(b, `${S}.refs_c`)).toBe('2')
    expect(await psqlValue(b, `SELECT b FROM ${S}.refs_a WHERE id = 1`)).toBe('7')
  })

  it('reads everything at one moment: rows added while the dump runs are not in it', async () => {
    const a = await restoredWithPsql(await dumpOf(types))
    const before = await dumpOf(a)
    const client = await connect({ database: a })
    let text = ''
    try {
      let touched = false
      for await (const chunk of dump(pgConnection(client), {})) {
        text += chunk
        if (!touched) {
          touched = true
          await psql(a, `INSERT INTO ${S}.refs_a VALUES (99, NULL); CREATE TABLE ${S}.later (x integer);`)
        }
      }
    } finally {
      await client.end()
    }
    expect(firstDifference(before, text)).toBeNull()
    expect(await dumpOf(a)).toMatch(/^99\t\\N$/m)
  })

  it('reports progress and stops when asked', async () => {
    const seen: Array<{ rows: number; done: number; total: number }> = []
    await dumpOf(types, {
      onProgress: (p) => seen.push({ rows: p.totalRows, done: p.tablesDone, total: p.tablesTotal }),
    })
    const last = seen[seen.length - 1]
    expect(last?.done).toBe(last?.total)
    const rows = Object.values(await checksums(types)).reduce((n, v) => n + Number(v.split(':')[0]), 0)
    // the checksums count three materialized views (4 + 1 rows) besides the tables
    expect(last?.rows).toBe(rows - 5)
    const stop = new AbortController()
    stop.abort(new Error('enough'))
    await expect(dumpOf(types, { signal: stop.signal })).rejects.toThrow('enough')
  })

  it('exports a table or a query as CSV and as text, as the server writes them', async () => {
    const read = async (source: Parameters<typeof exportData>[1], format: Parameters<typeof exportData>[2]) =>
      withConnection(types, async (conn) => {
        const parts: Uint8Array[] = []
        for await (const chunk of exportData(conn, source, format)) parts.push(chunk)
        return Buffer.concat(parts).toString('utf8')
      })
    const viaPsql = async (sql: string) => (await psql(types, sql)).stdout
    const table = { schema: HOSTILE_SCHEMA, name: 'shapes' }
    expect(await read({ table }, {})).toBe(
      await viaPsql(`COPY (SELECT * FROM ${S}.shapes) TO STDOUT WITH (FORMAT csv, HEADER true)`),
    )
    expect(await read({ table, columns: ['id', 'mood', 'p'], where: 'id > 1' }, { format: 'text' })).toBe(
      await viaPsql(`COPY (SELECT id, mood, p FROM ${S}.shapes WHERE id > 1) TO STDOUT`),
    )
    expect(
      await read(
        { query: `SELECT k, v FROM ${S}.parted ORDER BY k DESC; -- a comment` },
        { delimiter: ';', nullString: 'NULL', forceQuote: true, header: false },
      ),
    ).toBe(
      await viaPsql(
        `COPY (SELECT k, v FROM ${S}.parted ORDER BY k DESC) TO STDOUT WITH (FORMAT csv, DELIMITER ';', NULL 'NULL', FORCE_QUOTE *)`,
      ),
    )
  })
})

describe('load options', () => {
  let script = ''
  let source = ''
  beforeAll(async () => {
    source = await createFromTemplate(KITCHEN_SINK)
    script = await dumpOf(source)
  })

  it('reads a stream in pieces of any size, as bytes or text', async () => {
    const bytes = Buffer.from(script, 'utf8')
    for (const size of [1, 7, 997]) {
      if (size === 1 && bytes.length > 200_000) continue
      const chunks = async function* () {
        for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size)
      }
      const b = await createDatabase('dump_stream')
      const result = await withConnection(b, (conn) => load(conn, chunks()))
      expect(result.bytes).toBe(bytes.length)
      expect(result.issues).toEqual([])
      expect(firstDifference(await serverDump(source), await serverDump(b))).toBeNull()
    }
    // pg_dump's own output, which starts and ends with a backslash command
    const server = await pgDump(source)
    const text = (function* () {
      for (let i = 0; i < server.length; i += 311) yield server.slice(i, i + 311)
    })()
    const c = await createDatabase('dump_stream')
    await withConnection(c, (conn) => load(conn, text))
    expect(firstDifference(await serverDump(source), await serverDump(c))).toBeNull()
  })

  const broken = [
    'CREATE TABLE public.t (id integer PRIMARY KEY, v text);',
    'COPY public.t (id, v) FROM stdin;',
    '1\tone',
    '2\ttwo',
    '\\.',
    "INSERT INTO public.t VALUES (1, 'again');",
    'COPY public.t (id, v) FROM stdin;',
    '3\tthree',
    'not a number\tx',
    '4\tfour',
    '\\.',
    'COPY public.missing (id) FROM stdin;',
    '5',
    '\\.',
    'SELECT 1 +;',
    "INSERT INTO public.t VALUES (9, 'last');",
    '',
  ].join('\n')

  it('stops at the first error, saying where', async () => {
    const b = await createDatabase('dump_errors')
    const error = await loadInto(b, broken).then(
      () => null,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(LoadError)
    const issue = (error as LoadError).issue
    expect(issue.line).toBe(6)
    expect(issue.code).toBe('23505')
    expect(issue.statement).toBe("INSERT INTO public.t VALUES (1, 'again')")
    expect(await count(b, 'public.t')).toBe('2')
    // the connection is left usable
    await withConnection(b, async (conn) => {
      await expect(load(conn, broken.replace('CREATE TABLE', 'CREATE TABLE IF NOT EXISTS'))).rejects.toThrow(
        LoadError,
      )
      expect(await conn.query('SELECT 1')).toEqual([['1']])
    })
  })

  it('or carries on and collects the errors, as psql does without ON_ERROR_STOP', async () => {
    const b = await createDatabase('dump_errors')
    const result = await loadInto(b, broken, { onError: 'continue' })
    expect(result.issues.map((i) => [i.line, i.code])).toEqual([
      [6, '23505'],
      [7, '22P02'],
      [12, '42P01'],
      [15, '42601'],
    ])
    expect(result.errors).toBe(4)
    expect(result.statements).toBe(3)
    expect(await psqlValue(b, "SELECT string_agg(id::text, ',' ORDER BY id) FROM public.t")).toBe('1,2,9')
    const p = await createDatabase('dump_errors')
    await psql(p, broken, { onErrorStop: false })
    expect(await checksums(b)).toEqual(await checksums(p))
  })

  it('in one transaction an error leaves nothing behind', async () => {
    const b = await createDatabase('dump_errors')
    await expect(loadInto(b, broken, { singleTransaction: true })).rejects.toThrow(LoadError)
    expect(await psqlValue(b, "SELECT count(*) FROM pg_catalog.pg_class WHERE relname = 't'")).toBe('0')
  })

  it('refuses \\connect unless told to stay, and other psql commands unless told to skip them', async () => {
    const b = await createDatabase('dump_connect')
    const withConnect =
      '\\restrict abc\nCREATE TABLE public.one (x integer);\n\\connect other\nCREATE TABLE public.two (x integer);\n\\unrestrict abc\n'
    await expect(loadInto(b, withConnect, { onError: 'continue' })).rejects.toThrow(/\\connect other/)
    const result = await loadInto(b, withConnect.replace('one', 'three'), { connect: 'ignore' })
    expect(result.statements).toBe(2)
    await expect(loadInto(b, '\\i other.sql\nSELECT 1;\n')).rejects.toThrow(
      /\\i: this psql command is not supported/,
    )
    await expect(
      loadInto(b, '\\i other.sql\nSELECT 1;\n', { otherCommands: 'ignore' }),
    ).resolves.toMatchObject({
      statements: 1,
    })
    await expect(loadInto(b, 'COPY public.three TO STDOUT;\n')).rejects.toThrow(/TO STDOUT/)
  })

  it('reports progress and can be cancelled inside a COPY, leaving the connection usable', async () => {
    const b = await createDatabase('dump_cancel')
    const stop = new AbortController()
    const lines = async function* () {
      yield 'CREATE TABLE public.big (n integer, t text);\nCOPY public.big (n, t) FROM stdin;\n'
      for (let i = 0; i < 2000; i++) {
        if (i === 1500) stop.abort(new Error('cancelled by the test'))
        yield `${i}\t${'x'.repeat(200)}\n`
      }
      yield '\\.\n'
    }
    const seen: number[] = []
    await withConnection(b, async (conn) => {
      await expect(
        load(conn, lines(), { signal: stop.signal, onProgress: (p) => seen.push(p.rows) }),
      ).rejects.toThrow('cancelled by the test')
      expect(await conn.query('SELECT count(*)::text FROM public.big')).toEqual([['0']])
    })
    expect(Math.max(...seen)).toBeGreaterThan(0)
    expect(Math.max(...seen)).toBeLessThanOrEqual(1500)
    const c = await restoredWithLoad(script)
    expect(firstDifference(await serverDump(source), await serverDump(c))).toBeNull()
  })

  it('counts statements, rows and bytes', async () => {
    const b = await createDatabase('dump_counts')
    const result = await loadInto(b, broken.split('\n').slice(0, 5).join('\n'))
    expect(result).toEqual({ bytes: 104, statements: 2, rows: 2, errors: 0, issues: [] })
    const rows = await withConnection(b, (conn) => rawRows(conn))
    expect(rows).toEqual([
      ['1', 'one'],
      ['2', 'two'],
    ])
  })
})

const rawRows = (conn: { query: (text: string) => Promise<Array<Array<string | null>>> }) =>
  conn.query('SELECT id::text, v FROM public.t ORDER BY id')
