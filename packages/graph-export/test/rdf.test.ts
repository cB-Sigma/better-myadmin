import type { Quad } from '@rdfjs/types'
import { isomorphic } from 'rdf-isomorphic'
import { describe, expect, it } from 'vitest'
import {
  type GColumn,
  type GTable,
  GraphExportError,
  NS,
  type Serialization,
  baseIriProblem,
  canonicalJson,
  enumValues,
  pct,
  splitQName,
} from '../src/index.ts'
import { OPTIONS, SCHEMA, memorySource } from './fixture.ts'
import { parse, text } from './helpers.ts'

const SERS: Serialization[] = ['turtle', 'ntriples', 'rdfxml', 'jsonld']
const B = OPTIONS.baseIri
const find = (quads: Quad[], s: string | null, p: string | null) =>
  quads.filter((q) => (s === null || q.subject.value === s) && (p === null || q.predicate.value === p))
const one = (quads: Quad[], s: string, p: string) => {
  const hits = find(quads, s, p)
  expect(hits, `${s} ${p}`).toHaveLength(1)
  return hits[0]?.object as Quad['object'] & { datatype?: { value: string } }
}

describe('knowledge graph export, RDF family [X66]', () => {
  for (const doc of [
    { format: 'owl', content: 'data' },
    { format: 'owl', content: 'schema' },
    { format: 'rdfs', content: 'data' },
    { format: 'shacl', content: 'schema' },
    { format: 'r2rml', content: 'schema' },
  ] as const) {
    it(`${doc.format} (${doc.content}): the four serializations hold the same graph`, async () => {
      const graphs: Quad[][] = []
      for (const serialization of SERS)
        graphs.push(await parse(await text({ ...doc, serialization }), serialization))
      const [turtle, ...rest] = graphs as [Quad[], ...Quad[][]]
      expect(turtle.length).toBeGreaterThan(20)
      rest.forEach((g, i) => {
        expect(g.length, SERS[i + 1]).toBe(turtle.length)
        expect(isomorphic(turtle, g), SERS[i + 1]).toBe(true)
      })
    })
  }

  it('rows follow the Direct Mapping: row IRIs from the key, a literal per non-NULL column, references', async () => {
    const q = await parse(await text({ format: 'owl', serialization: 'ntriples' }), 'ntriples')
    const ann = `${B}customer/id=1`
    expect(one(q, ann, `${NS.rdf}type`).value).toBe(`${B}customer`)
    expect(one(q, ann, `${B}customer#email`).value).toBe('ann@example.org')
    // a column name with a space is percent-encoded; the value is a plain string
    expect(one(q, ann, `${B}customer#full%20name`)).toMatchObject({
      value: "Ann O'Hara",
      datatype: { value: `${NS.xsd}string` },
    })
    const typed = (col: string) => {
      const o = one(q, ann, `${B}customer#${col}`)
      return [o.value, o.datatype?.value.replace(NS.xsd, 'xsd:')]
    }
    expect(typed('id')).toEqual(['1', 'xsd:integer'])
    expect(typed('active')).toEqual(['true', 'xsd:boolean'])
    expect(typed('balance')).toEqual(['10.50', 'xsd:decimal'])
    expect(typed('big')).toEqual(['12345678901234567890.1234567890', 'xsd:decimal'])
    expect(typed('joined')).toEqual(['2024-02-29', 'xsd:date'])
    expect(typed('last_login')).toEqual(['2024-03-01T08:15:00', 'xsd:dateTime'])
    expect(typed('wake')).toEqual(['07:30:00', 'xsd:time'])
    expect(typed('born')).toEqual(['1990', 'xsd:gYear'])
    expect(typed('avatar')).toEqual(['00FF10', 'xsd:hexBinary'])
    expect(typed('flags')).toEqual(['5', 'xsd:integer'])
    expect(typed('score')).toEqual(['1.5E20', 'xsd:double'])
    expect(typed('visits')).toEqual(['18446744073709551615', 'xsd:integer'])
    expect(typed('tier')).toEqual(['pro', 'xsd:string'])
    expect(typed('tags')).toEqual(['a,b', 'xsd:string'])
    expect(one(q, ann, `${B}customer#prefs`)).toMatchObject({
      value: '{"a":"x","b":[1,2]}',
      datatype: { value: `${NS.rdf}JSON` },
    })
    expect(one(q, ann, `${B}customer#loc`)).toMatchObject({
      value: 'POINT(1 2)',
      datatype: { value: `${NS.geo}wktLiteral` },
    })

    // NULL: no triple; a value outside its type (zero date, a TIME past 24 h) stays a string
    const bob = `${B}customer/id=2`
    expect(find(q, bob, `${B}customer#big`)).toHaveLength(0)
    expect(one(q, bob, `${B}customer#joined`)).toMatchObject({
      value: '0000-00-00',
      datatype: { value: `${NS.xsd}string` },
    })
    expect(one(q, bob, `${B}customer#wake`).datatype?.value).toBe(`${NS.xsd}string`)
    expect(one(q, bob, `${B}customer#active`).value).toBe('false')
    expect(one(q, bob, `${B}customer#full%20name`).value).toBe('Bob "the builder"\nJr. <b&b>')
    expect(one(q, bob, `${B}customer#tags`).value).toBe('')
    expect(find(q, `${B}customer/id=3`, null)).toHaveLength(3)

    // composite keys and references; a reserved word and non-ASCII names need nothing special
    expect(one(q, `${B}order/id=101`, `${B}order#ref-customer_id`).value).toBe(ann)
    expect(one(q, `${B}order/id=101`, `${B}order#ref-parent_id`).value).toBe(`${B}order/id=100`)
    expect(find(q, `${B}order/id=102`, `${B}order#ref-customer_id`)).toHaveLength(0)
    const line = `${B}order_line/order_id=100;sku=B%202%2Fx;rev=1`
    expect(one(q, line, `${B}order_line#ref-sku;rev`).value).toBe(`${B}product/sku=B%202%2Fx;rev=1`)
    expect(one(q, `${B}product/sku=A-1;rev=1`, `${B}product#名前`).value).toBe('椅子')
    expect(one(q, `${B}product/sku=A-1;rev=1`, `${B}product#back%60tick`).value).toBe('7')
    // a reference to a unique key that is not the primary key points at the row all the same
    expect(one(q, `${B}coupon/code=WELCOME1`, `${B}coupon#ref-customer_email`).value).toBe(ann)
    // the junction table keeps its rows in RDF
    expect(find(q, `${B}product_tag/sku=A-1;rev=1;tag_id=2`, null)).toHaveLength(6)

    // a table without a primary key: a blank node per row (duplicates stay two rows)
    const audit = q.filter(
      (x) => x.predicate.value === `${NS.rdf}type` && x.object.value === `${B}audit%20log`,
    )
    expect(audit.map((x) => x.subject.termType)).toEqual(['BlankNode', 'BlankNode', 'BlankNode'])
    expect(new Set(audit.map((x) => x.subject.value)).size).toBe(3)
    const refs = q.filter((x) => x.predicate.value === `${B}audit%20log#ref-customer_id`)
    expect(refs.map((x) => x.object.value)).toEqual([ann, ann])
    expect(refs.every((x) => audit.some((a) => a.subject.value === x.subject.value))).toBe(true)
  })

  it('options: TINYINT(1) as a number, binary as base64, schema only writes no row', async () => {
    const q = await parse(
      await text({ format: 'owl', serialization: 'ntriples', tinyintAsBoolean: false, binaryAs: 'base64' }),
      'ntriples',
    )
    expect(one(q, `${B}customer/id=1`, `${B}customer#active`)).toMatchObject({
      value: '1',
      datatype: { value: `${NS.xsd}integer` },
    })
    expect(one(q, `${B}customer/id=1`, `${B}customer#avatar`)).toMatchObject({
      value: 'AP8Q',
      datatype: { value: `${NS.xsd}base64Binary` },
    })
    expect(one(q, `${B}customer#avatar`, `${NS.rdfs}range`).value).toBe(`${NS.xsd}base64Binary`)
    const schema = await parse(
      await text({ format: 'owl', content: 'schema', serialization: 'ntriples' }),
      'ntriples',
    )
    expect(find(schema, `${B}customer/id=1`, null)).toHaveLength(0)
  })

  it('OWL: a class per table, datatype and object properties, keys, labels and comments', async () => {
    const q = await parse(await text({ format: 'owl', content: 'schema' }), 'turtle')
    const types = (s: string) =>
      find(q, s, `${NS.rdf}type`)
        .map((x) => x.object.value.replace(NS.owl, 'owl:'))
        .sort()
    expect(types(B)).toEqual(['owl:Ontology'])
    expect(types(`${B}customer`)).toEqual(['owl:Class'])
    expect(one(q, `${B}customer`, `${NS.rdfs}comment`).value).toBe('People who buy')
    expect(types(`${B}customer#email`)).toEqual(['owl:DatatypeProperty', 'owl:FunctionalProperty'])
    expect(one(q, `${B}customer#email`, `${NS.rdfs}comment`).value).toBe('Login name')
    expect(one(q, `${B}customer#email`, `${NS.rdfs}domain`).value).toBe(`${B}customer`)
    expect(one(q, `${B}customer#balance`, `${NS.rdfs}range`).value).toBe(`${NS.xsd}decimal`)
    expect(types(`${B}order_line#ref-sku;rev`)).toEqual(['owl:FunctionalProperty', 'owl:ObjectProperty'])
    expect(one(q, `${B}order_line#ref-sku;rev`, `${NS.rdfs}range`).value).toBe(`${B}product`)
    // owl:hasKey: the primary key columns as an RDF list
    const list: string[] = []
    let node = one(q, `${B}product`, `${NS.owl}hasKey`).value
    while (node !== `${NS.rdf}nil`) {
      list.push(one(q, node, `${NS.rdf}first`).value)
      node = one(q, node, `${NS.rdf}rest`).value
    }
    expect(list).toEqual([`${B}product#sku`, `${B}product#rev`])
    expect(find(q, `${B}audit%20log`, `${NS.owl}hasKey`)).toHaveLength(0)
  })

  it('RDFS: rdfs:Class and rdf:Property with domain and range, nothing from OWL', async () => {
    const doc = await text({ format: 'rdfs', content: 'schema' })
    expect(doc).not.toContain('owl:')
    const q = await parse(doc, 'turtle')
    expect(one(q, `${B}tag`, `${NS.rdf}type`).value).toBe(`${NS.rdfs}Class`)
    expect(one(q, `${B}tag#label`, `${NS.rdf}type`).value).toBe(`${NS.rdf}Property`)
    expect(one(q, `${B}product_tag#ref-tag_id`, `${NS.rdfs}range`).value).toBe(`${B}tag`)
  })

  it('R2RML: a TriplesMap per table that yields the same triples from the live database', async () => {
    const q = await parse(await text({ format: 'r2rml' }), 'turtle')
    const M = 'http://example.org/shop-mapping/'
    const rr = (n: string) => `${NS.rr}${n}`
    const obj = (s: string, p: string) => one(q, s, p)
    expect(obj(`${M}product`, `${NS.rdf}type`).value).toBe(rr('TriplesMap'))
    expect(obj(obj(`${M}product`, rr('logicalTable')).value, rr('tableName')).value).toBe('product')
    const subject = obj(`${M}product`, rr('subjectMap')).value
    // the row IRI of the data export, with the key columns as references
    expect(obj(subject, rr('template')).value).toBe(`${B}product/sku={sku};rev={rev}`)
    expect(obj(subject, rr('class')).value).toBe(`${B}product`)
    // a name that is not a regular identifier is a delimited one, in references and templates alike
    expect(obj(obj(`${M}audit%20log`, rr('logicalTable')).value, rr('tableName')).value).toBe('"audit log"')
    const columns = find(q, null, rr('column')).map((x) => x.object.value)
    expect(columns).toContain('"full name"')
    expect(columns).toContain('"back`tick"')
    expect(columns).toContain('"名前"')
    // no primary key: a blank node from every column
    const blank = obj(`${M}audit%20log`, rr('subjectMap')).value
    expect(obj(blank, rr('termType')).value).toBe(rr('BlankNode'))
    expect(obj(blank, rr('template')).value).toBe('{customer_id}_{note}_{at}')
    // typed columns say their datatype; text columns leave it to the processor
    const om = (col: string) => {
      const pom = find(q, null, rr('predicate')).find((x) => x.object.value === col)?.subject.value as string
      return obj(pom, rr('objectMap')).value
    }
    expect(obj(om(`${B}customer#balance`), rr('datatype')).value).toBe(`${NS.xsd}decimal`)
    expect(obj(om(`${B}customer#active`), rr('datatype')).value).toBe(`${NS.xsd}boolean`)
    expect(find(q, om(`${B}customer#email`), rr('datatype'))).toHaveLength(0)
    // a composite reference: the parent map and a join condition per column pair
    const ref = om(`${B}order_line#ref-sku;rev`)
    expect(obj(ref, rr('parentTriplesMap')).value).toBe(`${M}product`)
    const joins = find(q, ref, rr('joinCondition')).map((j) => [
      obj(j.object.value, rr('child')).value,
      obj(j.object.value, rr('parent')).value,
    ])
    expect(joins.sort()).toEqual([
      ['rev', 'rev'],
      ['sku', 'sku'],
    ])
    expect(find(q, null, rr('parentTriplesMap'))).toHaveLength(SCHEMA.relations.length)
  })

  it('the base IRI must be absolute and end with a slash', async () => {
    expect(baseIriProblem('http://example.org/db/')).toBeNull()
    expect(baseIriProblem('urn:x:')).toMatch(/slash/)
    expect(baseIriProblem('example.org/db/')).toMatch(/absolute/)
    expect(baseIriProblem('http://exa mple.org/')).toMatch(/character/)
    await expect(text({ baseIri: 'nope' })).rejects.toBeInstanceOf(GraphExportError)
  })

  it('RDF/XML refuses a property it cannot name, before anything is written', async () => {
    const schema = structuredClone(SCHEMA)
    const coupon = schema.tables.find((t) => t.name === 'coupon') as GTable
    coupon.columns.push({ ...(coupon.columns[0] as GColumn), name: 'col 1' })
    await expect(text({ serialization: 'rdfxml' }, schema)).rejects.toThrow(/coupon\.col 1/)
    expect(await text({ serialization: 'turtle', content: 'schema' }, schema)).toContain('coupon#col%201')
    expect(splitQName('http://x/t#first%20name')).toEqual(['http://x/t#first%20', 'name'])
    expect(splitQName('http://x/t#a%201')).toBeNull()
  })

  it('helpers: percent-encoding, ENUM values, canonical JSON', () => {
    expect(pct('a b/c#d;e=f%')).toBe('a%20b%2Fc%23d%3Be%3Df%25')
    expect(pct('ü-名前_~.')).toBe('ü-名前_~.')
    expect(enumValues({ type: "enum('a','it''s','x\\\\y','')" } as never)).toEqual(['a', "it's", 'x\\y', ''])
    expect(canonicalJson('{"b": 1, "a": [true, null, {"z": 1.50, "y": "é"}]}')).toBe(
      '{"a":[true,null,{"y":"é","z":1.5}],"b":1}',
    )
    expect(canonicalJson('{oops')).toBeNull()
  })
})
