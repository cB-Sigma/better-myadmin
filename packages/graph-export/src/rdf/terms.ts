/** RDF terms and the vocabulary IRIs the exports use. */

export type Term =
  | { t: 'iri'; v: string }
  | { t: 'bnode'; v: string }
  /** `dt`: a datatype IRI (absent: xsd:string) */
  | { t: 'lit'; v: string; dt?: string }

export interface Triple {
  s: Term
  p: string
  o: Term
}

export const iri = (v: string): Term => ({ t: 'iri', v })
export const bnode = (v: string): Term => ({ t: 'bnode', v })
export const lit = (v: string, dt?: string): Term =>
  dt === undefined ? { t: 'lit', v } : { t: 'lit', v, dt }

export const NS = {
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  rdfs: 'http://www.w3.org/2000/01/rdf-schema#',
  owl: 'http://www.w3.org/2002/07/owl#',
  xsd: 'http://www.w3.org/2001/XMLSchema#',
  sh: 'http://www.w3.org/ns/shacl#',
  rr: 'http://www.w3.org/ns/r2rml#',
  geo: 'http://www.opengis.net/ont/geosparql#',
  dct: 'http://purl.org/dc/terms/',
} as const

export const RDF_TYPE = `${NS.rdf}type`
export const XSD_STRING = `${NS.xsd}string`

/** The triples of an RDF list of `items`; returns the list's head (rdf:nil for none). */
export function rdfList(items: Term[], label: () => string, out: Triple[]): Term {
  if (items.length === 0) return iri(`${NS.rdf}nil`)
  const nodes = items.map(() => bnode(label()))
  items.forEach((item, i) => {
    const node = nodes[i] as Term
    out.push({ s: node, p: `${NS.rdf}first`, o: item })
    out.push({ s: node, p: `${NS.rdf}rest`, o: nodes[i + 1] ?? iri(`${NS.rdf}nil`) })
  })
  return nodes[0] as Term
}
