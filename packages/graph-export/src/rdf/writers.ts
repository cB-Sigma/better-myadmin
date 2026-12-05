import { xmlSafe } from '../pg/xml.ts'
import { NS, RDF_TYPE, type Term, type Triple, XSD_STRING } from './terms.ts'

/**
 * The four RDF serializations. Each writer takes triples in any order and returns text as it goes
 * (nothing is kept but the current subject), so a whole database streams through.
 */
export interface RdfWriter {
  /** the start of the document */
  begin(): string
  /** triples; consecutive ones with the same subject are written together */
  write(triples: Triple[]): string
  end(): string
}

export type Serialization = 'turtle' | 'ntriples' | 'rdfxml' | 'jsonld'

export const SERIALIZATIONS: Record<Serialization, { ext: string; mime: string }> = {
  turtle: { ext: 'ttl', mime: 'text/turtle' },
  ntriples: { ext: 'nt', mime: 'application/n-triples' },
  rdfxml: { ext: 'rdf', mime: 'application/rdf+xml' },
  jsonld: { ext: 'jsonld', mime: 'application/ld+json' },
}

/** Thrown when a graph cannot be written in the chosen serialization. */
export class RdfWriteError extends Error {}

// ------------------------------------------------------------------ N-Triples / Turtle

/** IRIREF: the characters the grammar forbids are written as \u escapes. */
function iriRef(v: string): string {
  let out = '<'
  for (const ch of v) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp <= 0x20 || '<>"{}|^`\\'.includes(ch)) out += `\\u${cp.toString(16).toUpperCase().padStart(4, '0')}`
    else out += ch
  }
  return `${out}>`
}

function quoted(v: string): string {
  let out = '"'
  for (const ch of v) {
    const cp = ch.codePointAt(0) ?? 0
    if (ch === '"') out += '\\"'
    else if (ch === '\\') out += '\\\\'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (cp < 0x20 || cp === 0x7f) out += `\\u${cp.toString(16).toUpperCase().padStart(4, '0')}`
    else out += ch
  }
  return `${out}"`
}

function ntTerm(t: Term): string {
  if (t.t === 'iri') return iriRef(t.v)
  if (t.t === 'bnode') return `_:${t.v}`
  return t.dt === undefined || t.dt === XSD_STRING ? quoted(t.v) : `${quoted(t.v)}^^${iriRef(t.dt)}`
}

export class NTriplesWriter implements RdfWriter {
  begin(): string {
    return ''
  }
  write(triples: Triple[]): string {
    let out = ''
    for (const t of triples) out += `${ntTerm(t.s)} ${iriRef(t.p)} ${ntTerm(t.o)} .\n`
    return out
  }
  end(): string {
    return ''
  }
}

export type Prefix = keyof typeof NS
const PN_LOCAL = /^[A-Za-z][A-Za-z0-9_]*$/

/** Turtle: prefixed names for the well-known vocabularies, `;` between a subject's triples. */
export class TurtleWriter implements RdfWriter {
  #subject: string | null = null
  #predicate: string | null = null
  readonly #prefixes: Array<[string, string]>

  /** `prefixes`: the vocabularies the document uses (others are written as full IRIs) */
  constructor(prefixes: Prefix[] = ['rdf', 'rdfs', 'xsd']) {
    this.#prefixes = prefixes.map((p) => [p, NS[p]])
  }

  begin(): string {
    return `${this.#prefixes.map(([p, ns]) => `@prefix ${p}: <${ns}> .`).join('\n')}\n`
  }

  #iri(v: string): string {
    for (const [p, ns] of this.#prefixes) {
      if (v.startsWith(ns) && PN_LOCAL.test(v.slice(ns.length))) return `${p}:${v.slice(ns.length)}`
    }
    return iriRef(v)
  }

  #term(t: Term): string {
    if (t.t === 'iri') return this.#iri(t.v)
    if (t.t === 'bnode') return `_:${t.v}`
    if (t.dt === undefined || t.dt === XSD_STRING) return quoted(t.v)
    return `${quoted(t.v)}^^${this.#iri(t.dt)}`
  }

  write(triples: Triple[]): string {
    let out = ''
    for (const t of triples) {
      const s = this.#term(t.s)
      const p = t.p === RDF_TYPE ? 'a' : this.#iri(t.p)
      if (s === this.#subject) {
        if (p === this.#predicate) out += ` ,\n        ${this.#term(t.o)}`
        else out += ` ;\n    ${p} ${this.#term(t.o)}`
      } else {
        if (this.#subject !== null) out += ' .\n'
        out += `\n${s}\n    ${p} ${this.#term(t.o)}`
      }
      this.#subject = s
      this.#predicate = p
    }
    return out
  }

  end(): string {
    const out = this.#subject === null ? '' : ' .\n'
    this.#subject = null
    this.#predicate = null
    return out
  }
}

// ------------------------------------------------------------------ RDF/XML

const xmlText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const xmlAttr = (s: string) =>
  xmlText(s).replace(/"/g, '&quot;').replace(/\n/g, '&#10;').replace(/\r/g, '&#13;').replace(/\t/g, '&#9;')
/** XML 1.0 NameStartChar ranges (without the colon); NameChar adds the second list. */
const NAME_START_RANGES: Array<[number, number]> = [
  [0x41, 0x5a],
  [0x5f, 0x5f],
  [0x61, 0x7a],
  [0xc0, 0xd6],
  [0xd8, 0xf6],
  [0xf8, 0x2ff],
  [0x370, 0x37d],
  [0x37f, 0x1fff],
  [0x200c, 0x200d],
  [0x2070, 0x218f],
  [0x2c00, 0x2fef],
  [0x3001, 0xd7ff],
  [0xf900, 0xfdcf],
  [0xfdf0, 0xfffd],
]
const NAME_EXTRA_RANGES: Array<[number, number]> = [
  [0x2d, 0x2e],
  [0x30, 0x39],
  [0xb7, 0xb7],
  [0x300, 0x36f],
  [0x203f, 0x2040],
]
const inRanges = (ranges: Array<[number, number]>, cp: number) =>
  ranges.some(([lo, hi]) => cp >= lo && cp <= hi)
const isNameStart = (ch: string) => inRanges(NAME_START_RANGES, ch.charCodeAt(0))
const isNameChar = (ch: string) => isNameStart(ch) || inRanges(NAME_EXTRA_RANGES, ch.charCodeAt(0))

/** Splits a predicate IRI into a namespace and the longest XML name it ends with, or null. */
export function splitQName(v: string): [string, string] | null {
  let i = v.length
  while (i > 0 && isNameChar(v[i - 1] as string)) i--
  while (i < v.length && !isNameStart(v[i] as string)) i++
  return i < v.length && i > 0 ? [v.slice(0, i), v.slice(i)] : null
}

/** RDF/XML: one rdf:Description per run of triples with the same subject. */
export class RdfXmlWriter implements RdfWriter {
  #subject: string | null = null

  begin(): string {
    return `<?xml version="1.0" encoding="UTF-8"?>\n<rdf:RDF xmlns:rdf="${NS.rdf}">\n`
  }

  write(triples: Triple[]): string {
    let out = ''
    for (const t of triples) {
      const key = `${t.s.t}:${t.s.v}`
      if (key !== this.#subject) {
        if (this.#subject !== null) out += '  </rdf:Description>\n'
        out +=
          t.s.t === 'bnode'
            ? `  <rdf:Description rdf:nodeID="${xmlAttr(t.s.v)}">\n`
            : `  <rdf:Description rdf:about="${xmlAttr(t.s.v)}">\n`
        this.#subject = key
      }
      const q = splitQName(t.p)
      if (q === null)
        throw new RdfWriteError(`RDF/XML cannot name the property <${t.p}>: use another serialization`)
      const open = `    <p:${q[1]} xmlns:p="${xmlAttr(q[0])}"`
      if (t.o.t === 'iri') out += `${open} rdf:resource="${xmlAttr(t.o.v)}"/>\n`
      else if (t.o.t === 'bnode') out += `${open} rdf:nodeID="${xmlAttr(t.o.v)}"/>\n`
      else {
        const dt = t.o.dt === undefined || t.o.dt === XSD_STRING ? '' : ` rdf:datatype="${xmlAttr(t.o.dt)}"`
        // XML 1.0 has no way to write these control characters: they become U+FFFD here (and only here)
        out += `${open}${dt}>${xmlText(xmlSafe(t.o.v)).replace(/\r/g, '&#13;')}</p:${q[1]}>\n`
      }
    }
    return out
  }

  end(): string {
    const out = `${this.#subject === null ? '' : '  </rdf:Description>\n'}</rdf:RDF>\n`
    this.#subject = null
    return out
  }
}

// ------------------------------------------------------------------ JSON-LD

const RDF_JSON = `${NS.rdf}JSON`

/** JSON-LD (expanded node objects in one @graph): no context to resolve, so any processor reads it. */
export class JsonLdWriter implements RdfWriter {
  #subject: string | null = null
  #first = true
  #pending: Array<[string, string[]]> = []

  begin(): string {
    return '{\n  "@graph": [\n'
  }

  #id(t: Term): string {
    return t.t === 'bnode' ? `_:${t.v}` : t.v
  }

  #flush(): string {
    if (this.#subject === null) return ''
    const types = this.#pending.find(([p]) => p === RDF_TYPE)
    const parts = [`"@id": ${JSON.stringify(this.#subject)}`]
    if (types !== undefined) parts.push(`"@type": [${types[1].join(', ')}]`)
    for (const [p, values] of this.#pending) {
      if (p !== RDF_TYPE) parts.push(`${JSON.stringify(p)}: [${values.join(', ')}]`)
    }
    const out = `${this.#first ? '' : ',\n'}    { ${parts.join(', ')} }`
    this.#first = false
    this.#pending = []
    return out
  }

  write(triples: Triple[]): string {
    let out = ''
    for (const t of triples) {
      const s = this.#id(t.s)
      if (s !== this.#subject) {
        out += this.#flush()
        this.#subject = s
      }
      let value: string
      if (t.p === RDF_TYPE && t.o.t !== 'lit') value = JSON.stringify(this.#id(t.o))
      else if (t.o.t !== 'lit') value = `{ "@id": ${JSON.stringify(this.#id(t.o))} }`
      else if (t.o.dt === RDF_JSON) value = `{ "@value": ${t.o.v}, "@type": "@json" }`
      else if (t.o.dt === undefined || t.o.dt === XSD_STRING) value = `{ "@value": ${JSON.stringify(t.o.v)} }`
      else value = `{ "@value": ${JSON.stringify(t.o.v)}, "@type": ${JSON.stringify(t.o.dt)} }`
      const slot = this.#pending.find(([p]) => p === t.p)
      if (slot === undefined) this.#pending.push([t.p, [value]])
      else slot[1].push(value)
    }
    return out
  }

  end(): string {
    const out = `${this.#flush()}\n  ]\n}\n`
    this.#subject = null
    this.#first = true
    return out
  }
}

export function createRdfWriter(s: Serialization, prefixes?: Prefix[]): RdfWriter {
  if (s === 'turtle') return new TurtleWriter(prefixes)
  if (s === 'ntriples') return new NTriplesWriter()
  if (s === 'rdfxml') return new RdfXmlWriter()
  return new JsonLdWriter()
}
