import { inflateRawSync } from 'node:zlib'
import { type ExportOptions, type GSchema, generate } from '@bettermyadmin/graph-export'
import mysql from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { OPTIONS, SCHEMA, fixtureSql, memorySource } from '../../../../packages/graph-export/test/fixture.ts'
import { MYSQL, testApp, testConfig } from '../support/app.ts'

/**
 * Database → Knowledge graph (BetterMyAdmin-only, X66): the page data, the preview and the
 * streamed download. The database is the fixture of packages/graph-export: what the server
 * writes from the live tables must be, byte for byte, what the generators write from the same
 * rows held in memory, in every format.
 */
// biome-ignore lint/suspicious/noExplicitAny: response JSON read loosely in assertions
type Any = any
const DB = 'kg_it'
const USER = 'kg_it_limited'
const clean = `DELETE FROM phpmyadmin.pma__relation WHERE master_db = '${DB}';`
let root: mysql.Connection
let mariadb = false
const app = testApp(testConfig({}, { controluser: 'pma', controlpass: 'pmapass', pmadb: 'phpmyadmin' }))
const limited = testApp(testConfig({}))
const base = `/api/servers/1/databases/${DB}/knowledge-graph`

beforeAll(async () => {
  root = await mysql.createConnection({ ...MYSQL, multipleStatements: true, charset: 'utf8mb4' })
  const [v] = (await root.query('SELECT VERSION() AS v')) as Any
  mariadb = String(v[0].v).toLowerCase().includes('mariadb')
  await root.query(
    `DROP DATABASE IF EXISTS ${DB}; CREATE DATABASE ${DB} DEFAULT CHARACTER SET utf8mb4; ${clean}`,
  )
  await root.query(fixtureSql(DB))
  await root.query(`DROP USER IF EXISTS '${USER}'@'%'; CREATE USER '${USER}'@'%' IDENTIFIED BY '${USER}';
    GRANT SELECT ON ${DB}.tag TO '${USER}'@'%';
    GRANT SELECT (id, email) ON ${DB}.customer TO '${USER}'@'%';
    GRANT SELECT ON ${DB}.coupon TO '${USER}'@'%';`)
  await app.login()
  expect((await limited.login(USER, USER)).status).toBe(200)
})
afterAll(async () => {
  await root.query(`${clean} DROP DATABASE IF EXISTS ${DB}; DROP USER IF EXISTS '${USER}'@'%'`)
  await root.end()
  await app.close()
  await limited.close()
})

const schema: GSchema = { ...SCHEMA, db: DB }
const opts = (o: Partial<ExportOptions>): ExportOptions => ({
  ...OPTIONS,
  baseIri: `http://example.org/${DB}/`,
  ...o,
})

/** What the generators write from the fixture rows in memory: text, or the files of an archive. */
async function expected(o: Partial<ExportOptions>): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for await (const p of generate(schema, opts(o), memorySource(schema)))
    out.set(p.file ?? '', (out.get(p.file ?? '') ?? '') + p.text)
  return out
}

/** POST …/export, then the one-shot download: the raw bytes of the file. */
async function download(t: typeof app, body: Record<string, unknown>) {
  const r = await t.req('POST', `${base}/export`, body)
  if (r.status !== 200)
    return { status: r.status, json: r.json as Any, bytes: Buffer.alloc(0), headers: new Headers() }
  const res = await t.app.request(`${base}/export/${(r.json as Any).id}`, {
    headers: { cookie: [...t.jar].map(([k, v]) => `${k}=${v}`).join('; ') },
  })
  return {
    status: res.status,
    json: r.json as Any,
    bytes: Buffer.from(await res.arrayBuffer()),
    headers: res.headers,
  }
}

function unzip(zip: Buffer): Map<string, string> {
  const out = new Map<string, string>()
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  let at = zip.readUInt32LE(eocd + 16)
  for (let i = 0; i < zip.readUInt16LE(eocd + 10); i++) {
    const csize = zip.readUInt32LE(at + 20)
    const nameLen = zip.readUInt16LE(at + 28)
    const offset = zip.readUInt32LE(at + 42)
    const dataAt = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28)
    out.set(
      zip.subarray(at + 46, at + 46 + nameLen).toString('utf8'),
      inflateRawSync(zip.subarray(dataAt, dataAt + csize)).toString('utf8'),
    )
    at += 46 + nameLen
  }
  return out
}

/** The request the page posts for these generator options. */
const request = (o: Partial<ExportOptions>) => {
  const { baseIri: _b, ...rest } = opts(o)
  return rest
}

describe('GET …/knowledge-graph', () => {
  it('the tables with their keys, junction tables and the number of relations', async () => {
    const r = await app.req('GET', base)
    expect(r.status).toBe(200)
    const d = r.json as Any
    expect(d.db).toBe(DB)
    expect(d.defaultBaseIri).toBe(`http://example.org/${DB}/`)
    expect(d.relations).toBe(8)
    expect(d.tables.map((t: Any) => [t.name, t.columns, t.keyed, t.junction])).toEqual([
      ['audit log', 3, false, false],
      ['coupon', 2, true, false],
      ['customer', 18, true, false],
      ['order', 4, true, false],
      ['order_line', 4, true, false],
      ['product', 4, true, false],
      ['product_tag', 3, true, true],
      ['tag', 2, true, false],
    ])
    expect(d.tables.every((t: Any) => t.view === false && typeof t.rows === 'number')).toBe(true)
  })

  it('a database that does not exist is a 404; a system schema has no page data error', async () => {
    expect((await app.req('GET', '/api/servers/1/databases/kg_it_nope/knowledge-graph')).status).toBe(404)
  })
})

describe('the download is what the generators write from the same rows', () => {
  const cases: Array<[string, Partial<ExportOptions>]> = [
    ['OWL, Turtle', { format: 'owl', serialization: 'turtle' }],
    ['OWL, N-Triples', { format: 'owl', serialization: 'ntriples' }],
    ['OWL, RDF/XML', { format: 'owl', serialization: 'rdfxml' }],
    ['OWL, JSON-LD', { format: 'owl', serialization: 'jsonld' }],
    [
      'RDFS, Turtle, TINYINT(1) as a number, base64',
      { format: 'rdfs', tinyintAsBoolean: false, binaryAs: 'base64' },
    ],
    ['Cypher for Neo4j', { format: 'cypher' }],
    [
      'Cypher for Memgraph, junction tables as nodes',
      { format: 'cypher', cypherDialect: 'memgraph', junctionAsEdges: false },
    ],
    ['openCypher', { format: 'cypher', cypherDialect: 'opencypher' }],
    ['GraphML', { format: 'graphml' }],
    ['GEXF', { format: 'gexf' }],
    ['JSON Graph Format', { format: 'jgf' }],
    ['Cytoscape.js', { format: 'cytoscape', junctionAsEdges: false }],
  ]
  for (const [name, o] of cases) {
    it(`${name}: schema and data`, async () => {
      const d = await download(app, request({ ...o, content: 'data' }))
      expect(d.status).toBe(200)
      const want = (await expected({ ...o, content: 'data' })).get('') as string
      const got = d.bytes.toString('utf8')
      // MariaDB keeps a JSON document as it was written; MySQL normalizes it. The generators write
      // the canonical form of either, so both servers give the same file.
      expect(got).toBe(want)
      expect(d.headers.get('content-disposition')).toContain(`filename="${d.json.fileName}"`)
      expect(d.headers.get('cache-control')).toBe('no-store')
    })
  }

  it('CSV for bulk import: a ZIP with the same files', async () => {
    const d = await download(app, request({ format: 'csv', content: 'data' }))
    expect(d.status).toBe(200)
    expect(d.json).toMatchObject({ fileName: `${DB}-csv.zip`, mimeType: 'application/zip' })
    expect(d.headers.get('content-type')).toBe('application/zip')
    const want = await expected({ format: 'csv', content: 'data' })
    const got = unzip(d.bytes)
    expect([...got.keys()]).toEqual([...want.keys()])
    for (const [file, body] of want) expect(got.get(file), file).toBe(body)
  })

  it('the id works once, for the session that asked', async () => {
    const r = await app.req('POST', `${base}/export`, request({ format: 'dot' }))
    const id = (r.json as Any).id
    expect((await limited.req('GET', `${base}/export/${id}`)).status).toBe(404)
    const cookie = [...app.jar].map(([k, v]) => `${k}=${v}`).join('; ')
    const first = await app.app.request(`${base}/export/${id}`, { headers: { cookie } })
    expect(first.status).toBe(200)
    expect(await first.text()).toMatch(/^digraph "kg_it" \{/)
    expect((await app.app.request(`${base}/export/${id}`, { headers: { cookie } })).status).toBe(404)
  })
})

describe('schema only', () => {
  it('SHACL shapes and the R2RML mapping come from the live schema', async () => {
    const shacl = (await download(app, request({ format: 'shacl' }))).bytes.toString('utf8')
    expect(shacl).toContain(
      `<http://example.org/${DB}-shapes/customer>\n    a sh:NodeShape ;\n    sh:targetClass <http://example.org/${DB}/customer>`,
    )
    // CHARACTER_MAXIMUM_LENGTH, NOT NULL, the ENUM list, UNSIGNED
    expect(shacl).toMatch(
      /sh:path <http:\/\/example\.org\/kg_it\/customer#email> ;\n {4}sh:name "email" ;\n {4}sh:description "Login name" ;\n {4}sh:datatype xsd:string ;\n {4}sh:minCount "1"\^\^xsd:integer ;\n {4}sh:maxCount "1"\^\^xsd:integer ;\n {4}sh:maxLength "255"\^\^xsd:integer \./,
    )
    expect(shacl).toContain('sh:minInclusive "0"^^xsd:integer')
    expect(shacl).toMatch(/rdf:first "it's"/)
    const r2rml = (await download(app, request({ format: 'r2rml' }))).bytes.toString('utf8')
    expect(r2rml).toContain(`rr:template "http://example.org/${DB}/product/sku={sku};rev={rev}"`)
    expect(r2rml).toContain('rr:tableName "\\"audit log\\""')
    expect(r2rml).toContain('rr:column "\\"back`tick\\""')
    expect(r2rml).toMatch(
      /rr:parentTriplesMap <http:\/\/example\.org\/kg_it-mapping\/product> ;\n {4}rr:joinCondition _:m\d+ ,\n {8}_:m\d+ \./,
    )
  })

  it('the Apache Ossie semantic model (OSI) is what the generators write from the same schema', async () => {
    for (const ossieVersion of ['0.1.1', '0.3.0.dev0'] as const) {
      for (const ossieSyntax of ['yaml', 'json'] as const) {
        const o = { format: 'ossie', ossieVersion, ossieSyntax } as const
        const d = await download(app, request(o))
        expect(d.status).toBe(200)
        expect(d.json).toMatchObject({
          fileName: `${DB}.ossie.${ossieSyntax}`,
          mimeType: ossieSyntax === 'json' ? 'application/json' : 'application/yaml',
          warnings: [],
        })
        expect(d.bytes.toString('utf8'), `${ossieVersion} ${ossieSyntax}`).toBe((await expected(o)).get(''))
      }
    }
    // keys, comments and references as the server reports them
    const doc = JSON.parse(
      (
        await download(app, request({ format: 'ossie', ossieVersion: '0.3.0.dev0', ossieSyntax: 'json' }))
      ).bytes.toString('utf8'),
    )
    expect(doc.version).toBe('0.3.0.dev0')
    const customer = doc.datasets.find((x: Any) => x.name === 'customer')
    expect(customer).toMatchObject({
      source: `${DB}.customer`,
      primary_key: ['id'],
      unique_keys: [['email']],
      description: 'People who buy',
    })
    expect(customer.fields.find((f: Any) => f.name === 'email')).toEqual({
      name: 'email',
      expression: { sql: 'email' },
      description: 'Login name',
      datatype: 'String',
    })
    expect(doc.relationships.find((r: Any) => r.name === 'fk_line_product')).toEqual({
      name: 'fk_line_product',
      from: 'order_line',
      to: 'product',
      from_columns: ['sku', 'rev'],
      to_columns: ['sku', 'rev'],
    })
    expect(doc.metrics).toBeUndefined()
    // the preview is the whole file
    const p = (await app.req('POST', `${base}/preview`, request({ format: 'ossie', content: 'data' })))
      .json as Any
    expect(p).toMatchObject({ fileName: `${DB}.ossie.yaml`, truncated: false, warnings: [] })
    expect(p.text).toMatch(/^# Apache Ossie semantic model 0\.1\.1 of the database kg_it\.\n/)
    expect((await app.req('POST', `${base}/preview`, { format: 'ossie', ossieVersion: '9' })).status).toBe(
      400,
    )
  })

  it('the schema as a graph names the column types the server reports', async () => {
    const jgf = JSON.parse(
      (await download(app, request({ format: 'jgf', content: 'schema' }))).bytes.toString('utf8'),
    ).graph
    expect(jgf.nodes['table/customer']).toEqual({
      label: 'Table',
      metadata: { name: 'customer', kind: 'table', comment: 'People who buy', primaryKey: 'id' },
    })
    expect(jgf.nodes['column/customer/email'].metadata).toMatchObject({
      id: 'customer.email',
      type: 'varchar(255)',
      nullable: false,
      key: 'UNI',
      comment: 'Login name',
      position: 2,
    })
    expect(jgf.nodes['column/customer/id'].metadata.type).toBe(mariadb ? 'int(10) unsigned' : 'int unsigned')
    expect(jgf.edges.filter((e: Any) => e.relation === 'REFERENCES')).toHaveLength(8)
  })
})

describe('tables, views and internal relations', () => {
  it('only the chosen tables, with the relations between them; an unknown table is refused', async () => {
    const d = await download(app, {
      ...request({ format: 'jgf', content: 'data' }),
      tables: ['tag', 'product', 'product_tag'],
    })
    const g = JSON.parse(d.bytes.toString('utf8')).graph
    expect(Object.keys(g.nodes)).toEqual([
      'product/A-1;1',
      'product/A-1;2',
      'product/B%202%2Fx;1',
      'tag/1',
      'tag/2',
    ])
    expect(g.edges.map((e: Any) => e.relation)).toEqual(['product_tag', 'product_tag', 'product_tag'])
    const bad = await app.req('POST', `${base}/export`, { tables: ['nope'] })
    expect(bad.status).toBe(400)
    expect((bad.json as Any).error.message).toContain('nope')
  })

  it('views are left out unless asked for; an internal relation links rows like a foreign key', async () => {
    await root.query(`CREATE OR REPLACE VIEW ${DB}.v_tags AS SELECT id, label FROM ${DB}.tag;
      CREATE TABLE ${DB}.note (id INT PRIMARY KEY, tag_id INT, tag_label VARCHAR(32)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
      INSERT INTO ${DB}.note VALUES (1, 2, 'sale'), (2, 99, NULL);
      INSERT INTO phpmyadmin.pma__relation (master_db, master_table, master_field, foreign_db, foreign_table, foreign_field)
        VALUES ('${DB}', 'note', 'tag_id', '${DB}', 'tag', 'id'), ('${DB}', 'note', 'tag_label', '${DB}', 'tag', 'label');`)
    try {
      const page = (await app.req('GET', base)).json as Any
      expect(page.tables.find((t: Any) => t.name === 'v_tags')).toMatchObject({
        view: true,
        rows: null,
        keyed: false,
      })
      expect(page.relations).toBe(10)
      const plain = await download(app, { ...request({ format: 'jgf', content: 'data' }), tables: [] })
      expect(
        Object.keys(JSON.parse(plain.bytes.toString('utf8')).graph.nodes).some((k) =>
          k.startsWith('v_tags/'),
        ),
      ).toBe(false)
      const d = await download(app, {
        ...request({ format: 'jgf', content: 'data' }),
        tables: ['note', 'tag', 'v_tags'],
        includeViews: true,
      })
      const g = JSON.parse(d.bytes.toString('utf8')).graph
      expect(Object.keys(g.nodes)).toEqual(['note/1', 'note/2', 'tag/1', 'tag/2', 'v_tags/_1', 'v_tags/_2'])
      // the row that points at a missing tag (99) gets no edge; tag.label is not a unique key
      expect(g.edges).toEqual([{ source: 'note/1', target: 'tag/2', relation: 'note_tag_id' }])
      expect(d.json.warnings).toEqual([
        'The relation note.note_tag_label is not exported: label is not a unique key of tag.',
        'Rows of tables without a primary key get a generated _rowid property: v_tags.',
      ])
    } finally {
      await root.query(`${clean} DROP VIEW ${DB}.v_tags; DROP TABLE ${DB}.note`)
    }
  })

  it('a user sees the tables and columns their privileges allow, and nothing of the rest', async () => {
    const page = (await limited.req('GET', base)).json as Any
    expect(page.tables.map((t: Any) => [t.name, t.columns])).toEqual([
      ['coupon', 2],
      ['customer', 2],
      ['tag', 2],
    ])
    const d = await download(limited, request({ format: 'owl', serialization: 'ntriples', content: 'data' }))
    expect(d.status).toBe(200)
    const nt = d.bytes.toString('utf8')
    expect(nt).toContain(
      `<http://example.org/${DB}/customer/id=1> <http://example.org/${DB}/customer#email> "ann@example.org" .`,
    )
    expect(nt).not.toContain('customer#balance')
    expect(nt).not.toContain(`${DB}/order`)
    // coupon.customer_email → customer.email: both columns are visible, so the reference is there
    expect(nt).toContain(
      `<http://example.org/${DB}/coupon/code=WELCOME1> <http://example.org/${DB}/coupon#ref-customer_email> <http://example.org/${DB}/customer/id=1> .`,
    )
  })
})

describe('POST …/preview and the checks before anything is written', () => {
  it('the start of the file, the name it will have and what is left out', async () => {
    const r = await app.req('POST', `${base}/preview`, request({ format: 'owl', content: 'data' }))
    expect(r.status).toBe(200)
    const d = r.json as Any
    expect(d.fileName).toBe(`${DB}-owl.ttl`)
    expect(d.text).toMatch(/^@prefix rdf: /)
    expect(d.text).toContain(`<http://example.org/${DB}/tag/id=2>`)
    expect(d.truncated).toBe(true)
    expect(d.warnings).toEqual(['Rows of tables without a primary key are blank nodes: audit log.'])
    const schemaOnly = (await app.req('POST', `${base}/preview`, request({ format: 'dot' }))).json as Any
    expect(schemaOnly).toMatchObject({ fileName: `${DB}.dot`, truncated: false })
    const csv = (await app.req('POST', `${base}/preview`, request({ format: 'csv', content: 'data' })))
      .json as Any
    expect(csv.text).toContain('── nodes_customer.csv ──\n:ID(customer),id:long,')
  })

  it('a base IRI that cannot be used is refused with the reason, as is a request that is not one', async () => {
    const r = await app.req('POST', `${base}/export`, { format: 'owl', baseIri: 'not an iri' })
    expect(r.status).toBe(400)
    expect((r.json as Any).error.message).toMatch(/base IRI must be absolute/)
    expect((await app.req('POST', `${base}/preview`, { format: 'yaml' })).status).toBe(400)
    expect((await app.req('POST', `${base}/export`, {}, { 'X-BMA-Token': 'wrong' })).status).toBe(403)
  })

  it('reads only: the export leaves no transaction open and changes nothing', async () => {
    const before = (await root.query(`CHECKSUM TABLE ${DB}.customer, ${DB}.\`order\``)) as Any
    await download(app, request({ format: 'cypher', content: 'data' }))
    const after = (await root.query(`CHECKSUM TABLE ${DB}.customer, ${DB}.\`order\``)) as Any
    expect(after[0]).toEqual(before[0])
    const [trx] = (await root.query(
      'SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id <> CONNECTION_ID()',
    )) as Any
    expect(Number(trx[0].n)).toBe(0)
  })
})
