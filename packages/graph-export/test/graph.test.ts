import { inflateRawSync } from 'node:zlib'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { describe, expect, it } from 'vitest'
import {
  type GSchema,
  GraphExportError,
  ZipStream,
  junctionOf,
  planExport,
  propertyType,
  schemaDot,
  usableRelations,
} from '../src/index.ts'
import { OPTIONS, SCHEMA } from './fixture.ts'
import { files, text } from './helpers.ts'

// biome-ignore lint/suspicious/noExplicitAny: parsed documents of other tools' formats
type Any = any
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  parseTagValue: false,
  htmlEntities: true,
  isArray: (_name, _path, _leaf, isAttribute) => !isAttribute,
})
const xmlDoc = (doc: string): Any => {
  expect(XMLValidator.validate(doc)).toBe(true)
  return xmlParser.parse(doc)
}

/** The entries of a ZIP archive, read from its central directory. */
function unzip(zip: Buffer): Map<string, string> {
  const out = new Map<string, string>()
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  const count = zip.readUInt16LE(eocd + 10)
  let at = zip.readUInt32LE(eocd + 16)
  for (let i = 0; i < count; i++) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50)
    const csize = zip.readUInt32LE(at + 20)
    const size = zip.readUInt32LE(at + 24)
    const nameLen = zip.readUInt16LE(at + 28)
    const offset = zip.readUInt32LE(at + 42)
    const name = zip.subarray(at + 46, at + 46 + nameLen).toString('utf8')
    const dataAt = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28)
    const data = inflateRawSync(zip.subarray(dataAt, dataAt + csize))
    expect(data.length).toBe(size)
    out.set(name, data.toString('utf8'))
    at += 46 + nameLen
  }
  return out
}

/** RFC 4180 rows. */
function csvRows(doc: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < doc.length; i++) {
    const ch = doc[i] as string
    if (quoted) {
      if (ch === '"' && doc[i + 1] === '"') {
        cell += '"'
        i++
      } else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else cell += ch
  }
  return rows
}

const NODES = 19
const EDGES = 15

describe('knowledge graph export, property graphs [X66]', () => {
  it('the model: junction tables, the relations that can link rows, property types', () => {
    const t = (name: string) => SCHEMA.tables.find((x) => x.name === name) as GSchema['tables'][0]
    expect(junctionOf(t('product_tag'), SCHEMA)?.map((r) => r.name)).toEqual(['fk_pt_product', 'fk_pt_tag'])
    // order_line has a column of its own (qty); order has one reference only
    expect(junctionOf(t('order_line'), SCHEMA)).toBeNull()
    expect(junctionOf(t('order'), SCHEMA)).toBeNull()
    expect(usableRelations(SCHEMA).every((u) => u.skipped === null)).toBe(true)
    const types = Object.fromEntries(t('customer').columns.map((c) => [c.name, propertyType(c, OPTIONS)]))
    expect(types).toMatchObject({
      id: 'long',
      active: 'boolean',
      balance: 'double',
      big: 'string',
      joined: 'date',
      last_login: 'datetime',
      wake: 'time',
      born: 'long',
      avatar: 'string',
      flags: 'long',
      score: 'double',
      visits: 'string',
    })
    expect(propertyType(t('customer').columns[3] as never, { ...OPTIONS, tinyintAsBoolean: false })).toBe(
      'long',
    )
  })

  it('a reference to something that is not a unique key of a keyed table is left out, with the reason', () => {
    const schema = structuredClone(SCHEMA)
    schema.relations.push(
      {
        kind: 'internal',
        name: 'order_placed_at',
        table: 'order',
        columns: ['placed_at'],
        refTable: 'audit log',
        refColumns: ['at'],
      },
      {
        kind: 'fk',
        name: 'fk_loose',
        table: 'coupon',
        columns: ['code'],
        refTable: 'tag',
        refColumns: ['label'],
      },
    )
    const plan = planExport(schema, { ...OPTIONS, format: 'graphml' })
    expect(plan.warnings).toEqual([
      'The relation order.order_placed_at is not exported: audit log has no primary key, so its rows cannot be referenced.',
      'The relation coupon.fk_loose is not exported: label is not a unique key of tag.',
      'Rows of tables without a primary key get a generated _rowid property: audit log.',
      'Junction tables are written as edges: product_tag.',
    ])
    expect(() => planExport({ ...SCHEMA, tables: [] }, OPTIONS)).toThrow(GraphExportError)
  })

  it('Cypher (Neo4j): constraints on the keys, nodes and edges in UNWIND batches, typed literals', async () => {
    const doc = await text({ format: 'cypher' })
    expect(doc).toContain(
      'CREATE CONSTRAINT `customer_key` IF NOT EXISTS FOR (n:`customer`) REQUIRE n.`id` IS UNIQUE;',
    )
    expect(doc).toContain('REQUIRE (n.`sku`, n.`rev`) IS UNIQUE;')
    expect(doc).toContain('REQUIRE n.`_rowid` IS UNIQUE;')
    // every type class of the row, NULLs left out, quotes and line breaks escaped
    expect(doc).toContain(
      "{`id`: 1, `email`: 'ann@example.org', `full name`: 'Ann O\\'Hara', `active`: true, `balance`: 10.50, `big`: '12345678901234567890.1234567890', `joined`: date('2024-02-29'), `last_login`: localDateTime('2024-03-01T08:15:00'), `wake`: localTime('07:30:00'), `born`: 1990, `avatar`: '00FF10', `prefs`: '{\"a\":\"x\",\"b\":[1,2]}', `tier`: 'pro', `tags`: 'a,b', `loc`: 'POINT(1 2)', `flags`: 5, `score`: 1.5E20, `visits`: '18446744073709551615'}",
    )
    expect(doc).toContain(
      "`full name`: 'Bob \"the builder\"\\nJr. <b&b>', `active`: false, `balance`: -3.00, `joined`: '0000-00-00', `wake`: '838:59:59'",
    )
    expect(doc).toContain("{`sku`: 'A-1', `rev`: 1, `名前`: '椅子', `back``tick`: 7}")
    // edges match both ends by key; a composite key is matched on all its parts
    expect(doc).toContain(
      "UNWIND [\n  [[100, 'A-1', 1], ['A-1', 1]],\n  [[100, 'B 2/x', 1], ['B 2/x', 1]],\n  [[101, 'A-1', 2], ['A-1', 2]]\n] AS row\nMATCH (a:`order_line` {`order_id`: row[0][0], `sku`: row[0][1], `rev`: row[0][2]}), (b:`product` {`sku`: row[1][0], `rev`: row[1][1]})\nCREATE (a)-[:`fk_line_product`]->(b);",
    )
    // the junction table is an edge type, not a label
    expect(doc).not.toContain('(n:`product_tag`)')
    expect(doc).toContain(
      'MATCH (a:`product` {`sku`: row[0][0], `rev`: row[0][1]}), (b:`tag` {`id`: row[1][0]})\nCREATE (a)-[:`product_tag`]->(b);',
    )
    expect(doc.match(/^ {2}\{/gm)).toHaveLength(NODES)
    expect(doc.match(/^ {2}\[\[/gm)).toHaveLength(EDGES)
    const plain = await text({ format: 'cypher', junctionAsEdges: false })
    expect(plain).toContain('CREATE (n:`product_tag`) SET n = row;')
    expect(plain.match(/^ {2}\{/gm)).toHaveLength(NODES + 3)
    expect(plain.match(/^ {2}\[\[/gm)).toHaveLength(EDGES + 3)
  })

  it('Cypher dialects: Memgraph constraints and indexes; openCypher without schema statements or date functions', async () => {
    const mg = await text({ format: 'cypher', cypherDialect: 'memgraph' })
    expect(mg).toContain(
      'CREATE CONSTRAINT ON (n:`product`) ASSERT n.`sku`, n.`rev` IS UNIQUE;\nCREATE INDEX ON :`product`(`sku`);',
    )
    expect(mg).not.toContain('IF NOT EXISTS')
    const oc = await text({ format: 'cypher', cypherDialect: 'opencypher' })
    expect(oc).not.toMatch(/CONSTRAINT|INDEX|date\(|localDateTime\(/)
    expect(oc).toContain("`joined`: '2024-02-29'")
  })

  it('Cypher batches hold at most 500 rows', async () => {
    const many = { tag: Array.from({ length: 1201 }, (_, i) => [String(i + 1), `t${i}`]) }
    const schema = { ...SCHEMA, tables: SCHEMA.tables.filter((t) => t.name === 'tag'), relations: [] }
    const { memorySource } = await import('./fixture.ts')
    const doc = await text({ format: 'cypher' }, schema, memorySource(schema, many))
    expect(doc.match(/^UNWIND \[/gm)).toHaveLength(3)
    expect(doc.match(/^ {2}\{/gm)).toHaveLength(1201)
  })

  it('the schema as a graph: Table and Column nodes, HAS_COLUMN and REFERENCES edges with properties', async () => {
    const doc = await text({ format: 'cypher', content: 'schema' })
    expect(doc).toContain(
      "{`name`: 'customer', `kind`: 'table', `comment`: 'People who buy', `primaryKey`: 'id'}",
    )
    expect(doc).toContain(
      "{`id`: 'customer.email', `table`: 'customer', `name`: 'email', `position`: 2, `type`: 'varchar(255)', `nullable`: false, `key`: 'UNI', `comment`: 'Login name'}",
    )
    expect(doc).toContain(
      "[['order_line'], ['product'], {`name`: 'fk_line_product', `kind`: 'fk', `columns`: 'sku, rev', `refColumns`: 'sku, rev'}]",
    )
    expect(doc).toContain('CREATE (a)-[r:`REFERENCES`]->(b) SET r = row[2];')
    const columns = SCHEMA.tables.reduce((n, t) => n + t.columns.length, 0)
    const jgf = JSON.parse(await text({ format: 'jgf', content: 'schema' }))
    expect(Object.keys(jgf.graph.nodes)).toHaveLength(SCHEMA.tables.length + columns)
    expect(jgf.graph.edges).toHaveLength(columns + SCHEMA.relations.length)
  })

  it('GraphML: well-formed, typed keys shared by name, labels, every node and edge', async () => {
    const g = xmlDoc(await text({ format: 'graphml' })).graphml[0]
    const keys = Object.fromEntries(
      (g.key as Any[]).map((k) => [`${k['@for']}:${k['@attr.name']}`, [k['@id'], k['@attr.type']]]),
    )
    expect(keys['node:labels']).toEqual(['labels', 'string'])
    expect(keys['edge:label']).toEqual(['label', 'string'])
    // `id` is a long in customer, order and tag: one key; `sku` is text everywhere
    expect(keys['node:id']?.[1]).toBe('long')
    expect(keys['node:balance']?.[1]).toBe('double')
    expect(keys['node:active']?.[1]).toBe('boolean')
    expect(keys['node:joined']?.[1]).toBe('string')
    const graph = g.graph[0]
    expect(graph['@edgedefault']).toBe('directed')
    expect(graph.node).toHaveLength(NODES)
    expect(graph.edge).toHaveLength(EDGES)
    const data = (n: Any) => Object.fromEntries((n.data as Any[]).map((d) => [d['@key'], d['#text']]))
    const bob = data((graph.node as Any[]).find((n) => n['@id'] === 'customer/2'))
    expect(bob.labels).toBe(':customer')
    expect(bob[keys['node:full name']?.[0] as string]).toBe('Bob "the builder"\nJr. <b&b>')
    const ids = new Set((graph.node as Any[]).map((n) => n['@id']))
    expect((graph.edge as Any[]).every((e) => ids.has(e['@source']) && ids.has(e['@target']))).toBe(true)
  })

  it('GEXF 1.3: attributes declared, nodes then edges, the relation as the edge kind', async () => {
    const g = xmlDoc(await text({ format: 'gexf' })).gexf[0]
    expect(g['@version']).toBe('1.3')
    const graph = g.graph[0]
    const attrs = (graph.attributes as Any[]).find((a) => a['@class'] === 'node').attribute as Any[]
    expect(attrs[0]).toMatchObject({ '@id': '0', '@title': 'label', '@type': 'string' })
    expect(attrs.find((a) => a['@title'] === 'score')).toMatchObject({ '@type': 'double' })
    expect(graph.nodes[0].node).toHaveLength(NODES)
    expect(graph.edges[0].edge).toHaveLength(EDGES)
    expect(new Set((graph.edges[0].edge as Any[]).map((e) => e['@kind']))).toContain('product_tag')
    const empty = { ...SCHEMA, tables: SCHEMA.tables.filter((t) => t.name === 'tag'), relations: [] }
    const one = xmlDoc(await text({ format: 'gexf' }, empty)).gexf[0].graph[0]
    expect(one.nodes[0].node).toHaveLength(2)
  })

  it('JSON Graph Format and Cytoscape.js elements: numbers as numbers, large ones as text', async () => {
    const jgf = JSON.parse(await text({ format: 'jgf' })).graph
    expect(jgf.directed).toBe(true)
    expect(Object.keys(jgf.nodes)).toHaveLength(NODES)
    expect(jgf.edges).toHaveLength(EDGES)
    expect(jgf.nodes['customer/1']).toMatchObject({
      label: 'customer',
      metadata: {
        id: 1,
        active: true,
        balance: 10.5,
        big: '12345678901234567890.1234567890',
        score: 1.5e20,
        visits: '18446744073709551615',
        joined: '2024-02-29',
      },
    })
    expect(jgf.nodes['customer/3'].metadata).toEqual({ id: 3, email: 'ünï@example.org' })
    expect(jgf.edges).toContainEqual({
      source: 'order/101',
      target: 'order/100',
      relation: 'fk_order_parent',
    })
    const cy = JSON.parse(await text({ format: 'cytoscape' })).elements
    expect(cy.nodes).toHaveLength(NODES)
    expect(cy.edges).toHaveLength(EDGES)
    expect(cy.nodes.find((n: Any) => n.data.id === 'tag/2').data).toEqual({
      id: 'tag/2',
      label: 'tag',
      properties: { id: 2, label: 'sale' },
    })
    expect(cy.edges[0].data).toMatchObject({
      id: 'e0',
      source: 'audit%20log/_2',
      target: 'customer/1',
      label: 'fk_audit_customer',
    })
  })

  it('CSV for bulk import: a file per label and relation in one ZIP, neo4j-admin headers, NULL and "" kept apart', async () => {
    const { files: f, zip } = await files({ format: 'csv' })
    const entries = unzip(zip)
    expect([...entries.keys()]).toEqual([...f.keys()])
    for (const [name, body] of f) expect(entries.get(name)).toBe(body)
    expect([...f.keys()]).toEqual([
      'README.txt',
      'nodes_audit_log.csv',
      'nodes_coupon.csv',
      'nodes_customer.csv',
      'nodes_order.csv',
      'nodes_order_line.csv',
      'nodes_product.csv',
      'nodes_tag.csv',
      'relationships_audit_log__fk_audit_customer.csv',
      'relationships_coupon__fk_coupon_email.csv',
      'relationships_order__fk_order_customer.csv',
      'relationships_order__fk_order_parent.csv',
      'relationships_order_line__fk_line_order.csv',
      'relationships_order_line__fk_line_product.csv',
      'relationships_product__product_tag.csv',
    ])
    expect(f.get('README.txt')).toContain('  --nodes=nodes_customer.csv \\\n')
    expect(f.get('README.txt')).toContain('--relationships=relationships_product__product_tag.csv')
    const customers = csvRows(f.get('nodes_customer.csv') as string)
    expect(customers[0]?.slice(0, 5)).toEqual([
      ':ID(customer)',
      'id:long',
      'email:string',
      'full name:string',
      'active:boolean',
    ])
    expect(customers[0]?.slice(7, 10)).toEqual(['joined:date', 'last_login:localdatetime', 'wake:string'])
    expect(customers[0]?.at(-1)).toBe(':LABEL')
    expect(customers[2]?.[3]).toBe('Bob "the builder"\nJr. <b&b>')
    // a zero date would stop the import: the typed column is left empty; '' (SET with no member) is quoted
    const raw = (f.get('nodes_customer.csv') as string).split('\n')
    expect(raw[3]).toBe('Jr. <b&b>",false,-3.00,,,,838:59:59,,,,it\'s,"",,,,,customer')
    const rels = csvRows(f.get('relationships_order_line__fk_line_product.csv') as string)
    expect(rels[0]).toEqual([':START_ID(order_line)', ':END_ID(product)', ':TYPE'])
    expect(rels[2]).toEqual(['order_line/100;B%202%2Fx;1', 'product/B%202%2Fx;1', 'fk_line_product'])
    const nodes = [...f]
      .filter(([n]) => n.startsWith('nodes_'))
      .reduce((n, [, b]) => n + csvRows(b).length - 1, 0)
    const edges = [...f]
      .filter(([n]) => n.startsWith('relationships_'))
      .reduce((n, [, b]) => n + csvRows(b).length - 1, 0)
    expect([nodes, edges]).toEqual([NODES, EDGES])
  })

  it('DOT draws the schema: a record per table, an edge per relation', async () => {
    const dot = await text({ format: 'dot' })
    expect(dot).toMatch(/^digraph "shop" \{/)
    expect(dot).toContain(
      '"audit log" [label="{audit\\ log|customer_id\\ :\\ int\\ unsigned\\lnote\\ :\\ text\\lat\\ :\\ datetime\\l}"];',
    )
    expect(dot).toContain('"order_line" -> "product" [label="sku, rev"];')
    expect(dot.match(/ -> /g)).toHaveLength(SCHEMA.relations.length)
    expect(planExport(SCHEMA, { ...OPTIONS, format: 'dot' }).warnings).toEqual(['DOT draws the schema only.'])
  })

  it('DOT escapes backslashes, quotes, newlines and record structure in names', () => {
    const col = {
      type: 'int',
      dataType: 'int',
      nullable: false,
      comment: '',
      maxLength: null,
      precision: null,
    }
    const dot = schemaDot({
      db: 'a\\"b',
      tables: [
        {
          name: 'x\\y"{z}|<w>\n',
          view: false,
          comment: '',
          columns: [{ ...col, name: 'c\\"' }],
          primaryKey: [],
          uniqueKeys: [],
        },
      ],
      relations: [],
    })
    expect(dot).toMatch(/^digraph "a\\\\\\"b" \{/)
    expect(dot).toContain(String.raw`"x\\y\"{z}|<w>\n" [label="{x\\y\"\{z\}\|\<w\>\n|c\\\"\ :\ int\l}"];`)
  })

  it('the ZIP stream: entries larger than a block, empty entries, UTF-8 names', () => {
    const z = new ZipStream(new Date(2024, 5, 1, 12, 0, 0))
    const big = 'żółw,"x"\n'.repeat(700_000)
    const bufs = [
      ...z.file('ünï/a.csv'),
      ...z.data(big.slice(0, 1000)),
      ...z.data(big.slice(1000)),
      ...z.file('empty.txt'),
      ...z.file('b.txt'),
      ...z.data('b'),
      ...z.end(),
    ]
    const out = unzip(Buffer.concat(bufs))
    expect([...out.keys()]).toEqual(['ünï/a.csv', 'empty.txt', 'b.txt'])
    expect(out.get('ünï/a.csv') === big).toBe(true)
    expect(out.get('empty.txt')).toBe('')
    expect(out.get('b.txt')).toBe('b')
  })

  it('what the file will be', () => {
    const plan = (format: Any, extra = {}) => planExport(SCHEMA, { ...OPTIONS, format, ...extra })
    expect(plan('cypher')).toMatchObject({ extension: 'cypher', zip: false })
    expect(plan('csv')).toMatchObject({ extension: 'zip', mimeType: 'application/zip', zip: true })
    expect(plan('owl', { serialization: 'jsonld' })).toMatchObject({
      extension: 'jsonld',
      mimeType: 'application/ld+json',
    })
    expect(plan('owl').warnings).toEqual(['Rows of tables without a primary key are blank nodes: audit log.'])
    expect(plan('owl', { content: 'schema' }).warnings).toEqual([])
  })
})
