import { Store } from 'n3'
import SHACLValidator from 'rdf-validate-shacl'
import { describe, expect, it } from 'vitest'
import { NS } from '../src/index.ts'
import { OPTIONS, ROWS, SCHEMA, memorySource } from './fixture.ts'
import { parse, text } from './helpers.ts'

const B = OPTIONS.baseIri
const S = 'http://example.org/shop-shapes/'

async function validate(rows = ROWS, o: Parameters<typeof text>[0] = {}) {
  const shapes = new Store(await parse(await text({ format: 'shacl', ...o }), 'turtle'))
  const data = new Store(
    await parse(
      await text({ format: 'owl', content: 'data', ...o }, SCHEMA, memorySource(SCHEMA, rows)),
      'turtle',
    ),
  )
  const report = await new SHACLValidator(shapes).validate(data)
  return {
    shapes,
    conforms: report.conforms,
    results: report.results.map(
      (r) =>
        `${r.focusNode?.value} ${r.path?.value} ${r.sourceConstraintComponent?.value.replace(NS.sh, 'sh:')}`,
    ),
  }
}

describe('knowledge graph export, SHACL shapes [X66]', () => {
  it('the exported rows conform to the exported shapes (checked by rdf-validate-shacl)', async () => {
    // the two values of the fixture that do not fit their column's type are the only findings
    const r = await validate()
    expect(r.results.sort()).toEqual([
      `${B}customer/id=2 ${B}customer#joined sh:DatatypeConstraintComponent`,
      `${B}customer/id=2 ${B}customer#wake sh:DatatypeConstraintComponent`,
    ])
    const clean = structuredClone(ROWS)
    ;(clean.customer as string[][])[1]![6] = '2023-12-31'
    ;(clean.customer as string[][])[1]![8] = '23:59:59'
    expect(await validate(clean)).toMatchObject({ conforms: true, results: [] })
    expect(await validate(clean, { tinyintAsBoolean: false, binaryAs: 'base64' })).toMatchObject({
      conforms: true,
    })
  })

  it('the shapes catch what the table forbids: NOT NULL, the type, the ENUM list, the length, the reference', async () => {
    const { shapes } = await validate()
    const bad = new Store(
      await parse(
        `@prefix x: <${B}customer#> . @prefix xsd: <${NS.xsd}> .
         <${B}customer/id=9> a <${B}customer> ; x:id "-1"^^xsd:integer ; x:tier "gold" ; x:balance "ten" .
         <${B}coupon/code=X> a <${B}coupon> ; <${B}coupon#code> "${'x'.repeat(9)}" ; <${B}coupon#ref-customer_email> <${B}tag/id=1> .
         <${B}tag/id=1> a <${B}tag> ; <${B}tag#id> "1"^^xsd:integer ; <${B}tag#label> "t" , "u" .`,
        'turtle',
      ),
    )
    const report = await new SHACLValidator(shapes).validate(bad)
    const found = report.results
      .map((r) => `${r.path?.value.replace(B, '')} ${r.sourceConstraintComponent?.value.replace(NS.sh, '')}`)
      .sort()
    expect(found).toEqual([
      'coupon#code MaxLengthConstraintComponent',
      'coupon#ref-customer_email ClassConstraintComponent',
      'customer#balance DatatypeConstraintComponent',
      'customer#email MinCountConstraintComponent',
      'customer#id MinInclusiveConstraintComponent',
      'customer#tier InConstraintComponent',
      'tag#label MaxCountConstraintComponent',
    ])
  })

  it('a node shape per table targets its class; shapes live outside the data namespace', async () => {
    const { shapes } = await validate()
    const targets = shapes
      .getQuads(null, `${NS.sh}targetClass`, null, null)
      .map((q) => `${q.subject.value} -> ${q.object.value}`)
    expect(targets).toContain(`${S}audit%20log -> ${B}audit%20log`)
    expect(targets).toHaveLength(SCHEMA.tables.length)
  })
})
