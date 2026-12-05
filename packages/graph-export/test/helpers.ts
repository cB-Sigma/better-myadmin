import type { Quad } from '@rdfjs/types'
import jsonld from 'jsonld'
import { Parser } from 'n3'
import { RdfXmlParser } from 'rdfxml-streaming-parser'
import {
  type ExportOptions,
  type GSchema,
  type RowSource,
  type Serialization,
  ZipStream,
  generate,
} from '../src/index.ts'
import { OPTIONS, SCHEMA, memorySource } from './fixture.ts'

/** The whole export as text (a single-file format). */
export async function text(
  o: Partial<ExportOptions>,
  schema: GSchema = SCHEMA,
  source: RowSource = memorySource(),
) {
  let out = ''
  for await (const p of generate(schema, { ...OPTIONS, ...o }, source)) out += p.text
  return out
}

/** The files of a several-file export, and the same as a ZIP archive. */
export async function files(
  o: Partial<ExportOptions>,
  schema: GSchema = SCHEMA,
  source: RowSource = memorySource(),
) {
  const out = new Map<string, string>()
  const zip = new ZipStream(new Date(2024, 0, 2, 3, 4, 6))
  const bufs: Buffer[] = []
  let file: string | null = null
  for await (const p of generate(schema, { ...OPTIONS, ...o }, source)) {
    const name = p.file ?? 'export'
    if (name !== file) {
      bufs.push(...zip.file(name))
      file = name
    }
    bufs.push(...zip.data(p.text))
    out.set(name, (out.get(name) ?? '') + p.text)
  }
  bufs.push(...zip.end())
  return { files: out, zip: Buffer.concat(bufs) }
}

/** Parses a serialization with an independent parser (N3.js, rdfxml-streaming-parser, jsonld.js). */
export async function parse(doc: string, s: Serialization): Promise<Quad[]> {
  if (s === 'turtle') return new Parser({ format: 'text/turtle' }).parse(doc)
  if (s === 'ntriples') return new Parser({ format: 'application/n-triples' }).parse(doc)
  if (s === 'jsonld') {
    const nq = (await jsonld.toRDF(JSON.parse(doc), { format: 'application/n-quads' })) as unknown as string
    return new Parser({ format: 'application/n-quads' }).parse(nq)
  }
  return new Promise((resolve, reject) => {
    const quads: Quad[] = []
    const p = new RdfXmlParser()
    p.on('data', (q: Quad) => quads.push(q))
    p.on('error', reject)
    p.on('end', () => resolve(quads))
    p.write(doc)
    p.end()
  })
}
