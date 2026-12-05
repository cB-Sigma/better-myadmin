import { readFileSync } from 'node:fs'
import Ajv2020 from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import {
  type GSchema,
  type GTable,
  type OssieOptions,
  type OssieVersion,
  ossieDocument,
  ossieName,
  ossieRelations,
  planExport,
  toYaml,
  yamlString,
} from '../src/index.ts'
import { OPTIONS, SCHEMA } from './fixture.ts'
import { text } from './helpers.ts'

// biome-ignore lint/suspicious/noExplicitAny: documents read loosely in assertions
type Any = any

// the official JSON Schemas of apache/ossie, unmodified (test/fixtures/ossie/README.md)
const schemaFile = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/ossie/${name}`, import.meta.url), 'utf8'))
const ajv = new Ajv2020({ allErrors: true, strict: false })
const VALIDATORS = {
  '0.1.1': ajv.compile(schemaFile('osi-schema-0.1.1.json')),
  '0.3.0.dev0': ajv.compile(schemaFile('ossie-schema-0.3.0.dev0.json')),
}
function expectValid(version: OssieVersion, doc: unknown) {
  const v = VALIDATORS[version]
  v(doc)
  expect(v.errors ?? []).toEqual([])
}
const model = (version: OssieVersion, doc: Any) => (version === '0.1.1' ? doc.semantic_model[0] : doc)

const VERSIONS: OssieVersion[] = ['0.1.1', '0.3.0.dev0']

describe('knowledge graph export, Apache Ossie semantic model [X66]', () => {
  for (const version of VERSIONS) {
    it(`${version}: YAML and JSON hold the same document, valid against the official JSON Schema`, async () => {
      const yaml = await text({ format: 'ossie', ossieVersion: version, ossieSyntax: 'yaml' })
      const json = await text({ format: 'ossie', ossieVersion: version, ossieSyntax: 'json' })
      const doc = JSON.parse(json)
      // an independent YAML parser (yaml, in its 1.2 core schema and in 1.1) reads the same value back
      expect(parseYaml(yaml)).toEqual(doc)
      expect(parseYaml(yaml, { version: '1.1' })).toEqual(doc)
      expect(doc).toEqual(
        ossieDocument(SCHEMA, { version, syntax: 'json', tinyintAsBoolean: OPTIONS.tinyintAsBoolean }),
      )
      expectValid(version, doc)
      expect(doc.version).toBe(version)
      expect(yaml.startsWith(`# Apache Ossie semantic model ${version} of the database shop.\n`)).toBe(true)
      expect(yaml).toContain(`\nversion: "${version}"\n`)
    })

    it(`${version}: tables are datasets with their keys; a database has no metrics`, () => {
      const m = model(version, ossieDocument(SCHEMA, { version, syntax: 'json', tinyintAsBoolean: true }))
      expect(m.name).toBe('shop')
      expect(m.metrics).toBeUndefined()
      expect(m.datasets.map((d: Any) => d.name)).toEqual(SCHEMA.tables.map((t) => t.name))
      const by = new Map<string, Any>(m.datasets.map((d: Any) => [d.name, d]))
      expect(by.get('customer')).toMatchObject({
        source: 'shop.customer',
        primary_key: ['id'],
        unique_keys: [['email']],
        description: 'People who buy',
      })
      // names that are not regular identifiers, or are keywords, are delimited with double quotes
      expect(by.get('audit log').source).toBe('shop."audit log"')
      expect(by.get('order').source).toBe('shop."order"')
      expect(by.get('audit log').primary_key).toBeUndefined()
      expect(by.get('order').unique_keys).toBeUndefined()
      expect(by.get('product_tag').primary_key).toEqual(['sku', 'rev', 'tag_id'])
      for (const d of m.datasets) expect(d.metrics).toBeUndefined()
    })

    it(`${version}: relations are relationships between fields, composite and self-referencing ones too`, () => {
      const m = model(version, ossieDocument(SCHEMA, { version, syntax: 'json', tinyintAsBoolean: true }))
      const rel = new Map<string, Any>(m.relationships.map((r: Any) => [r.name, r]))
      expect([...rel.keys()]).toEqual(SCHEMA.relations.map((r) => r.name))
      expect(rel.get('fk_line_product')).toEqual({
        name: 'fk_line_product',
        from: 'order_line',
        to: 'product',
        from_columns: ['sku', 'rev'],
        to_columns: ['sku', 'rev'],
      })
      expect(rel.get('fk_order_parent')).toMatchObject({ from: 'order', to: 'order', to_columns: ['id'] })
      // a unique key that is not the primary key is a target too
      expect(rel.get('fk_coupon_email')).toMatchObject({ to: 'customer', to_columns: ['email'] })
      // every name a key or a relationship uses is a declared field of its dataset
      const fields = new Map<string, Set<string>>(
        m.datasets.map((d: Any) => [d.name, new Set(d.fields.map((f: Any) => f.name))]),
      )
      for (const d of m.datasets)
        for (const k of [d.primary_key ?? [], ...(d.unique_keys ?? [])])
          for (const c of k) expect(fields.get(d.name)?.has(c), `${d.name}.${c}`).toBe(true)
      for (const r of m.relationships) {
        expect(r.from_columns.length).toBe(r.to_columns.length)
        for (const c of r.from_columns) expect(fields.get(r.from)?.has(c)).toBe(true)
        for (const c of r.to_columns) expect(fields.get(r.to)?.has(c)).toBe(true)
      }
    })
  }

  it('0.1.1: a field is its column in ANSI SQL; date columns are time dimensions', () => {
    const m = model(
      '0.1.1',
      ossieDocument(SCHEMA, { version: '0.1.1', syntax: 'json', tinyintAsBoolean: true }),
    )
    const f = new Map<string, Any>(
      m.datasets.find((d: Any) => d.name === 'customer').fields.map((x: Any) => [x.name, x]),
    )
    expect(f.get('email')).toEqual({
      name: 'email',
      expression: { dialects: [{ dialect: 'ANSI_SQL', expression: 'email' }] },
      description: 'Login name',
    })
    expect(f.get('full name').expression.dialects[0].expression).toBe('"full name"')
    expect([...f.values()].filter((x) => x.dimension?.is_time === true).map((x) => x.name)).toEqual([
      'joined',
      'last_login',
    ])
    expect([...f.values()].every((x) => x.datatype === undefined)).toBe(true)
    expect(m.relationships.every((r: Any) => r.cardinality === undefined)).toBe(true)
  })

  it('0.3.0.dev0: expression.sql, a data type per column, OneToOne where the referencing columns are a key', () => {
    const o: OssieOptions = { version: '0.3.0.dev0', syntax: 'json', tinyintAsBoolean: true }
    const m = ossieDocument(SCHEMA, o) as Any
    const types = (table: string, opts = o) =>
      Object.fromEntries(
        (ossieDocument(SCHEMA, opts) as Any).datasets
          .find((d: Any) => d.name === table)
          .fields.map((x: Any) => [x.name, x.datatype]),
      )
    expect(types('customer')).toEqual({
      id: 'Integer',
      email: 'String',
      'full name': 'String',
      active: 'Boolean',
      balance: 'Decimal',
      big: 'Decimal',
      joined: 'Date',
      last_login: 'DateTime',
      wake: 'Time',
      born: 'Integer',
      avatar: 'Opaque',
      prefs: 'Opaque',
      tier: 'String',
      tags: 'String',
      loc: 'Opaque',
      flags: 'Opaque',
      score: 'Float',
      visits: 'Integer',
    })
    expect(types('customer', { ...o, tinyintAsBoolean: false }).active).toBe('Integer')
    // TIMESTAMP is an instant, DATETIME is not
    expect(types('order').placed_at).toBe('DateTimeTz')
    const customer = m.datasets.find((d: Any) => d.name === 'customer')
    expect(customer.fields[2]).toEqual({
      name: 'full name',
      expression: { sql: '"full name"' },
      datatype: 'String',
    })
    expect(customer.fields.every((x: Any) => x.dimension === undefined)).toBe(true)
    // none of the fixture's references is a key of its own table
    expect(m.relationships.every((r: Any) => r.cardinality === undefined)).toBe(true)

    const profile: GTable = {
      name: 'profile',
      view: false,
      comment: '',
      primaryKey: ['customer_id'],
      uniqueKeys: [],
      columns: [{ ...(SCHEMA.tables[2] as GTable).columns[0]!, name: 'customer_id' }],
    }
    const one: GSchema = {
      db: 'shop',
      tables: [SCHEMA.tables[2] as GTable, profile],
      relations: [
        {
          kind: 'fk',
          name: 'fk_profile',
          table: 'profile',
          columns: ['customer_id'],
          refTable: 'customer',
          refColumns: ['id'],
        },
      ],
    }
    const doc = ossieDocument(one, o) as Any
    expect(doc.relationships[0].cardinality).toBe('OneToOne')
    expectValid('0.3.0.dev0', doc)
    expect(
      (ossieDocument(one, { ...o, version: '0.1.1' }) as Any).semantic_model[0].relationships[0].cardinality,
    ).toBeUndefined()
  })

  it('a relation that does not point at a key is left out with a warning; names stay unique', () => {
    const t = (name: string): GTable => ({
      name,
      view: false,
      comment: '',
      primaryKey: ['id'],
      uniqueKeys: [],
      columns: [
        { ...(SCHEMA.tables[2] as GTable).columns[0]!, name: 'id' },
        { ...(SCHEMA.tables[2] as GTable).columns[0]!, name: 'ref', nullable: true },
      ],
    })
    const rel = (
      kind: 'fk' | 'internal',
      name: string,
      table: string,
      refTable: string,
      refColumns: string[],
    ) => ({
      kind,
      name,
      table,
      columns: ['ref'],
      refTable,
      refColumns,
    })
    const schema: GSchema = {
      db: 'd',
      tables: [t('a'), t('b'), t('B')],
      relations: [
        rel('fk', 'fk_ref', 'a', 'b', ['id']),
        rel('fk', 'FK_REF', 'b', 'a', ['id']),
        rel('internal', 'fk_ref', 'B', 'a', ['id']),
        rel('internal', 'a_ref', 'a', 'b', ['ref']),
        rel('fk', 'fk_gone', 'a', 'gone', ['id']),
      ],
    }
    expect(ossieRelations(schema).map((r) => r.name)).toEqual([
      'fk_ref',
      'b_FK_REF',
      'B_fk_ref_2',
      null,
      null,
    ])
    const plan = planExport(schema, { ...OPTIONS, format: 'ossie' })
    expect(plan).toMatchObject({ extension: 'yaml', mimeType: 'application/yaml', zip: false })
    expect(plan.warnings).toEqual([
      'The relation a.a_ref is not exported: ref is not a unique key of b.',
      'The relation a.fk_gone is not exported: a table of the relation is not in the export.',
      'Ossie names do not tell upper case from lower case: b, B are one name.',
    ])
    expect(planExport(schema, { ...OPTIONS, format: 'ossie', ossieSyntax: 'json' })).toMatchObject({
      extension: 'json',
      mimeType: 'application/json',
    })
    for (const version of VERSIONS) {
      const doc = ossieDocument(schema, { version, syntax: 'json', tinyintAsBoolean: false })
      expectValid(version, doc)
      expect(model(version, doc).relationships.map((r: Any) => r.name)).toEqual([
        'fk_ref',
        'b_FK_REF',
        'B_fk_ref_2',
      ])
    }
  })

  it('a view is a dataset without keys; a model without relations has no relationships key', () => {
    const view: GTable = {
      ...(SCHEMA.tables[7] as GTable),
      name: 'v',
      view: true,
      primaryKey: [],
      uniqueKeys: [],
    }
    for (const version of VERSIONS) {
      const doc = ossieDocument(
        { db: 'd', tables: [view], relations: [] },
        { version, syntax: 'json', tinyintAsBoolean: false },
      )
      expectValid(version, doc)
      const m = model(version, doc)
      expect(m.relationships).toBeUndefined()
      expect(Object.keys(m.datasets[0])).toEqual(['name', 'source', 'fields'])
    }
  })

  it('names in expressions: regular identifiers as they are, everything else delimited', () => {
    expect(ossieName('order_id')).toBe('order_id')
    expect(ossieName('_x9')).toBe('_x9')
    expect(ossieName('Order')).toBe('"Order"')
    expect(ossieName('select')).toBe('"select"')
    expect(ossieName('date')).toBe('"date"')
    expect(ossieName('2024')).toBe('"2024"')
    expect(ossieName('a b')).toBe('"a b"')
    expect(ossieName('a"b')).toBe('"a""b"')
    expect(ossieName('größe')).toBe('"größe"')
    expect(ossieName('a$b')).toBe('"a$b"')
    expect(ossieName('a.b')).toBe('"a.b"')
  })

  it('odd names and comments survive YAML: an independent parser reads back what JSON holds', () => {
    const texts = [
      'plain',
      'two words',
      '',
      ' lead',
      'trail ',
      'true',
      'No',
      'null',
      '~',
      '123',
      '1e3',
      '0x1F',
      '2024-01-02',
      '12:30',
      'a: b',
      'a #b',
      '- a',
      '? a',
      '[a]',
      '{a}',
      'a, b',
      '*a',
      '&a',
      '!a',
      '|',
      '>',
      "it's",
      'say "hi"',
      'back\\slash',
      'line one\nline two\n',
      'cr\r\nlf',
      'tab\there',
      'nul\u0000bel\u0007',
      'nel\u0085ls\u2028ps\u2029bom\ufeff',
      'größe 日本語 😀',
      '%x',
      '@x',
      '`x`',
      'a.b-c_d',
      '.inf',
      '-',
      '--- doc',
      '...',
    ]
    for (const s of texts) {
      const y = toYaml({ v: s, list: [s, 'x'], nested: [{ [s === '' ? 'k' : s]: s }] })
      const want = { v: s, list: [s, 'x'], nested: [{ [s === '' ? 'k' : s]: s }] }
      expect(parseYaml(y), JSON.stringify(s)).toEqual(want)
      expect(parseYaml(y, { version: '1.1' }), JSON.stringify(s)).toEqual(want)
    }
    expect(yamlString('two words')).toBe('two words')
    expect(yamlString('yes')).toBe('"yes"')
    expect(yamlString('a\nb')).toBe('"a\\nb"')

    const col = (name: string, comment: string) => ({
      ...(SCHEMA.tables[2] as GTable).columns[1]!,
      name,
      comment,
    })
    const odd: GSchema = {
      db: 'my db',
      tables: [
        {
          name: 'Größe: "x" #1',
          view: false,
          comment: 'First line.\nSecond line: with a colon, a # and a "quote".\n',
          primaryKey: ['id, no'],
          uniqueKeys: [['yes', 'null'], ['日本語']],
          columns: [
            col('id, no', ''),
            col('yes', 'true'),
            col('null', '~'),
            col('日本語', 'tab\there'),
            col('[x]', "it's"),
          ],
        },
      ],
      relations: [],
    }
    for (const version of VERSIONS) {
      const o = { version, syntax: 'json', tinyintAsBoolean: false } as const
      const doc = ossieDocument(odd, o)
      expectValid(version, doc)
      const yaml = toYaml(doc)
      expect(parseYaml(yaml)).toEqual(doc)
      expect(parseYaml(yaml, { version: '1.1' })).toEqual(doc)
      const d = model(version, doc).datasets[0]
      expect(d.source).toBe('"my db"."Größe: ""x"" #1"')
      expect(d.primary_key).toEqual(['id, no'])
    }
  })

  it('writes the schema only, whatever content is asked', async () => {
    const a = await text({ format: 'ossie', content: 'data' })
    const b = await text({ format: 'ossie', content: 'schema' })
    expect(a).toBe(b)
  })
})
