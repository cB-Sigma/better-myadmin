import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  KITCHEN_SINK,
  createDatabase,
  createFromTemplate,
  dropCreatedDatabases,
} from '../../../../tests/pg/support/database.ts'
import { pgDump } from '../../../../tests/pg/support/docker.ts'
import { firstDifference, normaliseDump } from '../../../../tests/pg/support/dump.ts'
import { type Json, type PgApp, admin, pgApp, pgConfig, q } from './support.ts'

/**
 * Export and import of the engine-neutral API on a PostgreSQL server, over HTTP: the dump and its
 * way back, CSV in both directions, compression, limits, and what ends a transfer early.
 */
const LANG = 'sql:postgresql'

let db: string
let t: PgApp
let plain: PgApp
let dbPath: string

const text = (s: string) => new TextEncoder().encode(s)
const tableRef = (name: string, schema = 'public') => [
  { kind: 'database', name: db },
  { kind: 'schema', name: schema },
  { kind: 'table', name },
]

/** The events of an import answer. */
const events = (r: { text: string }): Json[] =>
  r.text
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Json)

async function download(app: PgApp, path: string, request: Json) {
  const ticket = await app.post(`${path}/export`, request)
  expect(ticket.status, JSON.stringify(ticket.json)).toBe(200)
  const file = await app.get(`/api/servers/1/transfer/download/${ticket.json.id}`)
  return { ticket: ticket.json, file }
}

const importScript = (app: PgApp, database: string, body: Uint8Array, params: Json = {}) =>
  app.req(
    'POST',
    `/api/servers/1/databases/${database}/import${Object.keys(params).length > 0 ? q(params) : ''}`,
    body,
  )

beforeAll(async () => {
  db = await createFromTemplate(KITCHEN_SINK)
  dbPath = `/api/servers/1/databases/${db}`
  for (const statement of [
    'CREATE TABLE public.bulk_t (id integer PRIMARY KEY, name text NOT NULL, note text)',
    `INSERT INTO public.bulk_t VALUES (1, 'one', NULL), (2, 'two, "quoted"', 'ünï'), (3, 'three', '')`,
    'GRANT SELECT ON public.bulk_t TO bma_plain',
    'CREATE TABLE public.secret_t (id integer)',
  ]) {
    await admin(statement, undefined, db)
  }
  t = pgApp()
  expect((await t.loginAs('super')).status).toBe(200)
  plain = pgApp()
  expect((await plain.loginAs('plain')).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await plain?.close()
  await dropCreatedDatabases()
})

describe('options', () => {
  it('describes the dump, the import, the bulk formats and the limits', async () => {
    const r = await t.get(`${dbPath}/transfer/options`)
    expect(r.status).toBe(200)
    const names = (r.json.dump as Json[]).map((o) => o.name)
    expect(names).toEqual(
      expect.arrayContaining(['content', 'owner', 'privileges', 'data', 'rowsPerInsert', 'transaction']),
    )
    expect((r.json.import as Json[]).map((o) => o.name)).toContain('singleTransaction')
    const bulk = r.json.bulk as Json[]
    expect(bulk.map((f) => f.id)).toEqual([
      'csv',
      'text',
      'json',
      'xml',
      'yaml',
      'latex',
      'mediawiki',
      'texytext',
      'htmlword',
      'ods',
      'odt',
      'pdf',
      'excel',
      'jsmodule',
      'toon',
    ])
    // the formats the server writes go out only, but for those it reads row by row
    expect(bulk.filter((f) => f.exportOnly !== true).map((f) => f.id)).toEqual([
      'csv',
      'text',
      'xml',
      'mediawiki',
      'ods',
    ])
    expect(r.json.resultFormats).toEqual(expect.arrayContaining(['csv', 'text', 'json', 'xml', 'ods', 'pdf']))
    expect(r.json.compressions).toEqual(['none', 'gzip', 'zip'])
    expect(r.json.filenameTemplates).toEqual({ database: '@DATABASE@', table: '@TABLE@' })
    expect(r.json.maxUploadSize).toBeGreaterThan(0)
  })

  it('offers only the compressions the configuration allows', async () => {
    const app = pgApp(pgConfig({}, { GZipDump: false, ZipDump: false }))
    try {
      await app.loginAs('super')
      expect((await app.get(`${dbPath}/transfer/options`)).json.compressions).toEqual(['none'])
      const refused = await app.post(`${dbPath}/export`, { kind: 'dump', compression: 'gzip' })
      expect(refused.status).toBe(400)
    } finally {
      await app.close()
    }
  })
})

describe('the dump and its way back', () => {
  it('exports a database that, imported, is the same database to pg_dump', async () => {
    const { ticket, file } = await download(t, dbPath, { kind: 'dump', compression: 'gzip' })
    expect(ticket.filename).toBe(`${db}.sql.gz`)
    expect(ticket.mimeType).toBe('application/gzip')
    expect(file.status).toBe(200)
    expect(file.res.headers.get('content-disposition')).toContain(`filename="${db}.sql.gz"`)
    const script = gunzipSync(file.bytes).toString('utf8')
    expect(script).toContain('-- PostgreSQL database dump')
    expect(script).toContain('COPY ')

    // the compressed file is uploaded as it was downloaded
    const copy = await createDatabase('transfer_copy')
    const r = await importScript(t, copy, file.bytes)
    expect(r.status).toBe(200)
    const ev = events(r)
    const done = ev[ev.length - 1] as Json
    expect(ev.filter((e) => e.type === 'issue')).toEqual([])
    expect(done).toMatchObject({ type: 'done', ok: true, errors: 0 })
    expect(done.statements).toBeGreaterThan(50)
    expect(done.records).toBeGreaterThan(0)
    expect(ev.some((e) => e.type === 'progress' && e.bytes > 0)).toBe(true)

    const a = normaliseDump(await pgDump(db))
    const b = normaliseDump(await pgDump(copy))
    expect(firstDifference(a, b)).toBeNull()
  }, 120_000)

  it('exports chosen tables as INSERT statements, structure or data only', async () => {
    const { file } = await download(t, dbPath, {
      kind: 'dump',
      objects: [tableRef('bulk_t')],
      options: { content: 'data', data: 'insert', columnNames: 'true', rowsPerInsert: '2' },
      filename: 'dump-@TABLE@-%Y',
    })
    expect(file.res.headers.get('content-disposition')).toContain(
      `filename="dump-bulk_t-${new Date().getFullYear()}.sql"`,
    )
    expect(file.text).not.toContain('CREATE TABLE')
    expect(file.text).toContain('INSERT INTO public.bulk_t (id, name, note) VALUES')
    expect(file.text.match(/INSERT INTO/g)).toHaveLength(2)

    const schema = await download(t, dbPath, {
      kind: 'dump',
      objects: [
        [
          { kind: 'database', name: db },
          { kind: 'schema', name: 'public' },
        ],
      ],
      options: { content: 'schema', owner: 'false' },
    })
    expect(schema.file.text).toContain('CREATE TABLE public.bulk_t')
    expect(schema.file.text).not.toContain('COPY ')
    expect(schema.file.text).not.toContain('OWNER TO')
    expect(schema.file.text).not.toContain('CREATE TABLE app.')
  })

  it('refuses an option it does not have before the file starts, as a JSON error', async () => {
    const ticket = await t.post(`${dbPath}/export`, { kind: 'dump', options: { nonsense: 'true' } })
    expect(ticket.status).toBe(200)
    const file = await t.get(`/api/servers/1/transfer/download/${ticket.json.id}`)
    expect(file.status).toBe(400)
    expect(file.json.error).toMatchObject({ code: 'ENGINE_ERROR' })
    expect(file.json.error.message).toContain('nonsense')
  })

  it('gives a download once, and only to the session that asked', async () => {
    const ticket = await t.post(`${dbPath}/export`, {
      kind: 'bulk',
      source: { container: tableRef('bulk_t') },
      format: 'csv',
    })
    expect((await plain.get(`/api/servers/1/transfer/download/${ticket.json.id}`)).status).toBe(404)
    expect((await t.get(`/api/servers/1/transfer/download/${ticket.json.id}`)).status).toBe(200)
    expect((await t.get(`/api/servers/1/transfer/download/${ticket.json.id}`)).status).toBe(404)
  })
})

describe('CSV and COPY text out', () => {
  it('writes a table as CSV, with the columns and the options asked for', async () => {
    const { ticket, file } = await download(t, dbPath, {
      kind: 'bulk',
      source: { container: tableRef('bulk_t') },
      format: 'csv',
    })
    expect(ticket).toMatchObject({ filename: 'bulk_t.csv', mimeType: 'text/csv' })
    expect(file.text).toBe('id,name,note\n1,one,\n2,"two, ""quoted""",ünï\n3,three,""\n')

    const some = await download(t, dbPath, {
      kind: 'bulk',
      source: { container: tableRef('bulk_t'), fields: ['name', 'id'] },
      format: 'csv',
      options: { header: 'false', delimiter: ';', nullString: 'NULL' },
    })
    expect(some.file.text).toBe('one;1\n"two, ""quoted""";2\nthree;3\n')
  })

  it('writes the result of a query, as COPY text or zipped CSV', async () => {
    const query = { language: LANG, text: 'SELECT id, note FROM public.bulk_t WHERE id < 3 ORDER BY id DESC' }
    const { ticket, file } = await download(t, dbPath, { kind: 'bulk', source: { query }, format: 'text' })
    expect(ticket.filename).toBe(`${db}.txt`)
    expect(file.text).toBe('2\tünï\n1\t\\N\n')

    const zipped = await download(t, dbPath, {
      kind: 'bulk',
      source: { query },
      format: 'csv',
      compression: 'zip',
      filename: 'result',
    })
    expect(zipped.ticket).toMatchObject({ filename: 'result.csv.zip', mimeType: 'application/zip' })
    // an archive any unzip reads: python's zipfile checks the checksum and the sizes
    const dir = mkdtempSync(join(tmpdir(), 'bma-zip-'))
    try {
      const path = join(dir, 'a.zip')
      writeFileSync(path, zipped.file.bytes)
      const out = execFileSync(
        'python3',
        [
          '-c',
          'import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(z.namelist()[0])\nsys.stdout.write(z.read(z.namelist()[0]).decode())',
          path,
        ],
        { encoding: 'utf8' },
      )
      expect(out).toBe('result.csv\nid,note\n2,ünï\n1,\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('takes one statement, and what the role may read', async () => {
    const two = await t.post(`${dbPath}/export`, {
      kind: 'bulk',
      source: { query: { language: LANG, text: 'SELECT 1; SELECT 2' } },
      format: 'csv',
    })
    const file = await t.get(`/api/servers/1/transfer/download/${two.json.id}`)
    expect(file.status).toBe(400)
    expect(file.json.error.message).toMatch(/one statement/)

    const ok = await download(plain, dbPath, {
      kind: 'bulk',
      source: { container: tableRef('bulk_t') },
      format: 'csv',
    })
    expect(ok.file.status).toBe(200)
    const denied = await plain.post(`${dbPath}/export`, {
      kind: 'bulk',
      source: { container: tableRef('secret_t') },
      format: 'csv',
    })
    const refused = await plain.get(`/api/servers/1/transfer/download/${denied.json.id}`)
    expect(refused.status).toBe(403)
    expect(refused.json.error).toMatchObject({ kind: 'permission', sqlstate: '42501' })

    const unknown = await t.post(`${dbPath}/export`, {
      kind: 'bulk',
      source: { container: tableRef('bulk_t') },
      format: 'xlsx',
    })
    expect(unknown.status).toBe(400)
  })
})

describe('the formats the server writes from the rows', () => {
  it('writes a table as JSON, XML, YAML, MediaWiki and LaTeX', async () => {
    const json = await download(t, dbPath, {
      kind: 'bulk',
      source: { container: tableRef('bulk_t') },
      format: 'json',
    })
    expect(json.ticket).toMatchObject({ filename: 'bulk_t.json' })
    const parsed = JSON.parse(json.file.text) as Json[]
    const data = parsed.find((x) => x.type === 'table') as Json
    expect(data.name).toBe('bulk_t')
    // values as text, as the MySQL export writes them
    expect(data.data).toEqual([
      { id: '1', name: 'one', note: null },
      { id: '2', name: 'two, "quoted"', note: 'ünï' },
      { id: '3', name: 'three', note: '' },
    ])

    const xml = await download(t, dbPath, {
      kind: 'bulk',
      source: { container: tableRef('bulk_t') },
      format: 'xml',
    })
    expect(xml.ticket.filename).toBe('bulk_t.xml')
    expect(xml.file.text).toContain('<table name="bulk_t">')
    expect(xml.file.text).toContain('<column name="name">two, &quot;quoted&quot;</column>')
    expect(xml.file.text).toContain('<column name="note">ünï</column>')

    const yaml = await download(t, dbPath, {
      kind: 'bulk',
      source: { container: tableRef('bulk_t') },
      format: 'yaml',
    })
    expect(yaml.file.text).toContain('  name: "two, \\"quoted\\""')
    expect(yaml.file.text).toContain('  note: null')

    const wiki = await download(t, dbPath, {
      kind: 'bulk',
      source: { container: tableRef('bulk_t') },
      format: 'mediawiki',
    })
    expect(wiki.file.text).toContain('{| class="wikitable sortable"')
    expect(wiki.file.text).toContain('| two, "quoted"')

    const latex = await download(t, dbPath, {
      kind: 'bulk',
      source: { container: tableRef('bulk_t') },
      format: 'latex',
    })
    expect(latex.file.text).toContain('\\begin{longtable}')
    expect(latex.file.text).toContain('\\textit{NULL}')
  })

  it('writes the result of a query as a spreadsheet, a document and a PDF', async () => {
    const query = { language: LANG, text: 'SELECT id, name FROM public.bulk_t ORDER BY id' }
    const ods = await download(t, dbPath, { kind: 'bulk', source: { query }, format: 'ods' })
    expect(ods.ticket.filename).toBe(`${db}.ods`)
    // an OpenDocument archive: its mimetype entry, and the rows in content.xml
    const dir = mkdtempSync(join(tmpdir(), 'bma-ods-'))
    try {
      const path = join(dir, 'a.ods')
      writeFileSync(path, ods.file.bytes)
      const out = execFileSync(
        'python3',
        [
          '-c',
          'import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(z.read("mimetype").decode())\nprint(z.read("content.xml").decode())',
          path,
        ],
        { encoding: 'utf8' },
      )
      expect(out).toContain('application/vnd.oasis.opendocument.spreadsheet')
      expect(out).toContain('<text:p>two, &quot;quoted&quot;</text:p>')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }

    const pdf = await download(t, dbPath, { kind: 'bulk', source: { query }, format: 'pdf' })
    expect(Buffer.from(pdf.file.bytes.subarray(0, 5)).toString('latin1')).toBe('%PDF-')

    const word = await download(t, dbPath, { kind: 'bulk', source: { query }, format: 'htmlword' })
    expect(word.file.text).toContain('<td class="print">two, &quot;quoted&quot;</td>')
  })

  it('writes binary values as hex, and only the columns asked for', async () => {
    const query = { language: LANG, text: "SELECT 7 AS n, '\\x00ff41'::bytea AS b" }
    const yaml = await download(t, dbPath, { kind: 'bulk', source: { query }, format: 'yaml' })
    // bytes as hex, as the MySQL export writes a binary column
    expect(yaml.file.text).toContain('b: "0x00ff41"')
    const some = await download(t, dbPath, {
      kind: 'bulk',
      source: { container: tableRef('bulk_t'), fields: ['name'] },
      format: 'yaml',
    })
    expect(some.file.text).toContain('name: "one"')
    expect(some.file.text).not.toContain('id:')
  })

  it('exports only a statement that reads, and what the role may read', async () => {
    const write = await t.post(`${dbPath}/export`, {
      kind: 'bulk',
      source: { query: { language: LANG, text: 'DELETE FROM public.bulk_t RETURNING *' } },
      format: 'xml',
    })
    expect(write.status).toBe(400)
    const ticket = await plain.post(`${dbPath}/export`, {
      kind: 'bulk',
      source: { container: tableRef('secret_t') },
      format: 'json',
    })
    expect(ticket.status).toBe(200)
    const file = await plain.get(`/api/servers/1/transfer/download/${ticket.json.id}`)
    expect(file.status).toBe(403)
    expect(file.json.error.kind ?? file.json.kind ?? file.json).toBeTruthy()
  })
})

describe('files read row by row', () => {
  const into = (table: string, format: string, body: Uint8Array, params: Json = {}) =>
    t.req('POST', `${dbPath}/schemas/public/tables/${table}/import${q({ format, ...params })}`, body)
  const rows = (table: string) => admin(`SELECT * FROM public.${table} ORDER BY 1`, undefined, db)
  const exported = [
    ['1', 'one', null],
    ['2', 'two, "quoted"', 'ünï'],
    ['3', 'three', ''],
  ]

  it('loads an OpenDocument spreadsheet, phpMyAdmin XML and a MediaWiki table written by the export', async () => {
    for (const format of ['ods', 'xml', 'mediawiki']) {
      const table = `rows_in_${format}`
      await admin(
        `CREATE TABLE public.${table} (id integer PRIMARY KEY, name text NOT NULL, note text)`,
        undefined,
        db,
      )
      const file = await download(t, dbPath, {
        kind: 'bulk',
        source: { container: tableRef('bulk_t') },
        format,
        ...(format === 'mediawiki' ? { options: { caption: 'false', headers: 'true' } } : {}),
      })
      const r = await into(
        table,
        format,
        file.file.bytes,
        format === 'ods' ? { options: { null: 'NULL' } } : {},
      )
      expect(r.status, `${format}: ${JSON.stringify(r.json)}`).toBe(200)
      expect(r.json).toEqual({ records: 3 })
      const got = await rows(table)
      // an empty text is written as nothing, and read back as NULL by the spreadsheet
      expect(got.map((x) => x.slice(0, 2))).toEqual(exported.map((x) => x.slice(0, 2)))
      expect(got[0]?.[2]).toBeNull()
      expect(got[1]?.[2]).toBe('ünï')
    }
  })

  it('maps the columns of a file without names by place, and refuses a file wider than the table', async () => {
    await admin('CREATE TABLE public.rows_narrow (id integer PRIMARY KEY)', undefined, db)
    const file = await download(t, dbPath, {
      kind: 'bulk',
      source: { container: tableRef('bulk_t') },
      format: 'xml',
    })
    const r = await into('rows_narrow', 'xml', file.file.bytes)
    expect(r.status).toBe(400)
    expect(await rows('rows_narrow')).toEqual([])
    const mapped = await into('rows_narrow', 'xml', file.file.bytes, { fields: ['id', null, null] })
    expect(mapped.json).toEqual({ records: 3 })
  })
})

describe('CSV in', () => {
  const importCsv = (app: PgApp, table: string, body: string, params: Json = {}) =>
    app.req(
      'POST',
      `${dbPath}/schemas/public/tables/${table}/import${Object.keys(params).length > 0 ? q(params) : ''}`,
      text(body),
    )
  const rows = (table: string) => admin(`SELECT * FROM public.${table} ORDER BY 1`, undefined, db)

  it('loads a file into a table, with a column mapping and options', async () => {
    await admin('CREATE TABLE public.csv_in (id integer PRIMARY KEY, name text, note text)', undefined, db)
    const a = await importCsv(t, 'csv_in', 'id,name,note\n1,one,\n2,"two, ""2""",ünï\n')
    expect(a.status, JSON.stringify(a.json)).toBe(200)
    expect(a.json).toEqual({ records: 2 })
    const b = await importCsv(t, 'csv_in', 'three;3\nNULL;4\n', {
      fields: ['name', 'id'],
      options: { header: 'false', delimiter: ';', nullString: 'NULL' },
    })
    expect(b.json).toEqual({ records: 2 })
    expect(await rows('csv_in')).toEqual([
      ['1', 'one', null],
      ['2', 'two, "2"', 'ünï'],
      ['3', 'three', null],
      ['4', null, null],
    ])
    // a gzip file is read through
    const c = await t.req(
      'POST',
      `${dbPath}/schemas/public/tables/csv_in/import${q({ format: 'text' })}`,
      gzipSync(text('5\tfive\t\\N\n')),
    )
    expect(c.json).toEqual({ records: 1 })
  })

  it('stores nothing of a file with a bad line, and says where', async () => {
    const before = await rows('csv_in')
    const r = await importCsv(t, 'csv_in', 'id,name,note\n10,ten,\nnot-a-number,x,\n')
    expect(r.status).toBe(400)
    expect(r.json.error).toMatchObject({ code: 'ENGINE_ERROR' })
    expect(r.json.error.message).toMatch(/invalid input syntax for type integer/)
    expect(await rows('csv_in')).toEqual(before)
    // the connection of the failed COPY is not reused: the next request works
    expect((await importCsv(t, 'csv_in', 'id,name,note\n11,eleven,\n')).json).toEqual({ records: 1 })
  })

  it('refuses a column that is not there, an option it does not have, and a role without the privilege', async () => {
    const column = await importCsv(t, 'csv_in', '1\n', { fields: ['nope'] })
    expect(column.status).toBe(404)
    expect(JSON.stringify(column.json)).toContain('42703')
    const opt = await importCsv(t, 'csv_in', '1\n', { options: { delimiter: 'ab' } })
    expect(opt.status).toBe(400)
    expect(opt.json.error.message).toMatch(/one single-byte character/)
    const denied = await importCsv(plain, 'bulk_t', 'id,name,note\n99,x,\n')
    expect(denied.status).toBe(403)
    expect((await importCsv(t, 'no_such_table', 'a\n')).status).toBe(404)
  })

  it('refuses an upload over MaxUploadSize', async () => {
    const app = pgApp(pgConfig({}, { MaxUploadSize: 64 }))
    try {
      await app.loginAs('super')
      const body = `id,name,note\n${'20,aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,\n'.repeat(4)}`
      const r = await importCsv(app, 'csv_in', body)
      expect(r.status).toBe(400)
      expect(r.json.error.message).toMatch(/too large/)
      expect(await admin('SELECT count(*) FROM public.csv_in WHERE id = 20', undefined, db)).toEqual([['0']])
    } finally {
      await app.close()
    }
  })
})

describe('a script in', () => {
  const script = [
    'CREATE TABLE public.imp_a (id integer PRIMARY KEY);',
    'INSERT INTO public.imp_a VALUES (1);',
    'INSERT INTO public.imp_a',
    '  VALUES (1);',
    'SELECT 1 +;',
    'INSERT INTO public.imp_a VALUES (2);',
    '',
  ].join('\n')
  const reset = () => admin('DROP TABLE IF EXISTS public.imp_a', undefined, db)
  const ids = () => admin('SELECT id FROM public.imp_a ORDER BY id', undefined, db)

  it('stops at the first statement that fails, and says which line and where in it', async () => {
    await reset()
    const ev = events(await importScript(t, db, text(script)))
    const issues = ev.filter((e) => e.type === 'issue')
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ line: 3, error: { kind: 'constraint', sqlState: '23505' } })
    expect(issues[0]?.error.statement).toContain('INSERT INTO public.imp_a')
    expect(ev[ev.length - 1]).toMatchObject({ type: 'done', ok: false, errors: 1 })
    expect(await ids()).toEqual([['1']])
  })

  it('goes on when asked to, reporting every failure with its position', async () => {
    await reset()
    const ev = events(await importScript(t, db, text(script), { onError: 'continue' }))
    const issues = ev.filter((e) => e.type === 'issue')
    expect(issues.map((e) => e.line)).toEqual([3, 5])
    expect(issues[1]?.error).toMatchObject({ kind: 'syntax', sqlState: '42601' })
    // an offset into the statement, at the semicolon that ended it too early
    expect(issues[1]?.error.position).toBe('SELECT 1 +'.length)
    expect(ev[ev.length - 1]).toMatchObject({ type: 'done', ok: false, errors: 2, statements: 3 })
    expect(await ids()).toEqual([['1'], ['2']])
  })

  it('keeps nothing of a script run in one transaction that fails', async () => {
    await reset()
    const ev = events(await importScript(t, db, text(script), { options: { singleTransaction: 'true' } }))
    expect(ev[ev.length - 1]).toMatchObject({ type: 'done', ok: false })
    expect(await admin(`SELECT pg_catalog.to_regclass('public.imp_a') IS NULL`, undefined, db)).toEqual([
      ['t'],
    ])
  })

  it('loads COPY blocks, as pg_dump writes them', async () => {
    await reset()
    const dump = [
      'CREATE TABLE public.imp_a (id integer PRIMARY KEY, note text);',
      'COPY public.imp_a (id, note) FROM stdin;',
      '1\tone',
      '2\t\\N',
      '\\.',
      '',
    ].join('\n')
    const ev = events(await importScript(t, db, text(dump)))
    expect(ev[ev.length - 1]).toMatchObject({ type: 'done', ok: true, records: 2, statements: 2 })
    expect(await admin('SELECT id, note FROM public.imp_a ORDER BY id', undefined, db)).toEqual([
      ['1', 'one'],
      ['2', null],
    ])
  })

  it('ends a script that runs longer than ExecTimeLimit, and leaves no backend behind', async () => {
    await reset()
    const app = pgApp(pgConfig({}, { ExecTimeLimit: 1 }))
    try {
      await app.loginAs('super')
      const started = Date.now()
      const ev = events(
        await importScript(app, db, text('CREATE TABLE public.imp_a (id integer);\nSELECT pg_sleep(30);\n')),
      )
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(ev[ev.length - 1]).toMatchObject({ type: 'failed', error: { kind: 'timeout' } })
      expect(
        await admin(
          `SELECT count(*) FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep(30)%' AND datname = $1`,
          [db],
        ),
      ).toEqual([['0']])
    } finally {
      await app.close()
    }
  })

  it('refuses an upload over MaxUploadSize, and what a role may not do', async () => {
    const app = pgApp(pgConfig({}, { MaxUploadSize: 32 }))
    try {
      await app.loginAs('super')
      const r = await importScript(app, db, text(`SELECT 1;\n${'-- padding\n'.repeat(20)}`))
      // a body without a declared length is cut off where the limit is
      const ev = events(r)
      expect(ev[ev.length - 1]).toMatchObject({ type: 'failed', error: { kind: 'too-large' } })
      const declared = await app.req('POST', `/api/servers/1/databases/${db}/import`, text('SELECT 1;'), {
        'content-length': '1000',
      })
      expect(declared.status).toBe(400)
    } finally {
      await app.close()
    }
    const ev = events(await importScript(plain, db, text('CREATE TABLE app.not_mine (id integer);\n')))
    expect(ev.find((e) => e.type === 'issue')?.error).toMatchObject({ kind: 'permission' })
  })
})
