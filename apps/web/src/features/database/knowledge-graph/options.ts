import type { KnowledgeGraphRequest } from '@bettermyadmin/contracts'

/**
 * Database → Knowledge graph (BetterMyAdmin-only, X66): what each format is and which options it
 * takes. The page shows an option only where it changes the file.
 */
export type KgFormat = KnowledgeGraphRequest['format']

export interface FormatInfo {
  format: KgFormat
  family: 'rdf' | 'graph' | 'semantic'
  /** shown in the format list (a proper name: not translated) */
  name: string
  /** writes the rows too when asked (the others describe the schema only) */
  data: boolean
}

export const FORMATS: FormatInfo[] = [
  { format: 'owl', family: 'rdf', name: 'OWL ontology', data: true },
  { format: 'rdfs', family: 'rdf', name: 'RDF Schema', data: true },
  { format: 'shacl', family: 'rdf', name: 'SHACL shapes', data: false },
  { format: 'r2rml', family: 'rdf', name: 'R2RML mapping', data: false },
  { format: 'cypher', family: 'graph', name: 'Cypher script', data: true },
  { format: 'graphml', family: 'graph', name: 'GraphML', data: true },
  { format: 'gexf', family: 'graph', name: 'GEXF', data: true },
  { format: 'csv', family: 'graph', name: 'CSV for bulk import (ZIP)', data: true },
  { format: 'jgf', family: 'graph', name: 'JSON Graph Format', data: true },
  { format: 'cytoscape', family: 'graph', name: 'Cytoscape.js JSON', data: true },
  { format: 'dot', family: 'graph', name: 'Graphviz DOT', data: false },
  { format: 'ossie', family: 'semantic', name: 'Apache Ossie semantic model (OSI)', data: false },
]

export const formatInfo = (f: KgFormat): FormatInfo => FORMATS.find((x) => x.format === f) as FormatInfo

export const SERIALIZATIONS: Array<[KnowledgeGraphRequest['serialization'], string]> = [
  ['turtle', 'Turtle (.ttl)'],
  ['ntriples', 'N-Triples (.nt)'],
  ['rdfxml', 'RDF/XML (.rdf)'],
  ['jsonld', 'JSON-LD (.jsonld)'],
]

export const CYPHER_DIALECTS: Array<[KnowledgeGraphRequest['cypherDialect'], string]> = [
  ['neo4j', 'Neo4j 5'],
  ['memgraph', 'Memgraph'],
  ['opencypher', 'openCypher'],
]

/** The released specification and the draft in development (apache/ossie, 5 December 2026). */
export const OSSIE_VERSIONS: Array<[KnowledgeGraphRequest['ossieVersion'], string]> = [
  ['0.1.1', '0.1.1'],
  ['0.3.0.dev0', '0.3.0.dev0'],
]

export const OSSIE_SYNTAXES: Array<[KnowledgeGraphRequest['ossieSyntax'], string]> = [
  ['yaml', 'YAML (.yaml)'],
  ['json', 'JSON (.json)'],
]

export interface FormState {
  format: KgFormat
  content: 'schema' | 'data'
  serialization: KnowledgeGraphRequest['serialization']
  baseIri: string
  tinyintAsBoolean: boolean
  binaryAs: 'hex' | 'base64'
  junctionAsEdges: boolean
  cypherDialect: KnowledgeGraphRequest['cypherDialect']
  ossieVersion: KnowledgeGraphRequest['ossieVersion']
  ossieSyntax: KnowledgeGraphRequest['ossieSyntax']
  /** null: every table (no view); else the chosen tables and views */
  tables: string[] | null
}

export const INITIAL: FormState = {
  format: 'owl',
  content: 'schema',
  serialization: 'turtle',
  baseIri: '',
  tinyintAsBoolean: false,
  binaryAs: 'hex',
  junctionAsEdges: true,
  cypherDialect: 'neo4j',
  ossieVersion: '0.1.1',
  ossieSyntax: 'yaml',
  tables: null,
}

/** Which options the page shows for a state. */
export function visibleOptions(s: FormState) {
  const info = formatInfo(s.format)
  const data = info.data && s.content === 'data'
  return {
    content: info.data,
    serialization: info.family === 'rdf',
    baseIri: info.family === 'rdf',
    // the two change datatypes: in the vocabulary, the shapes and the mapping as well as in the rows
    // (and the data type of a field in the Ossie draft; 0.1.1 has no data types)
    tinyintAsBoolean:
      info.family === 'rdf' || data || (s.format === 'ossie' && s.ossieVersion === '0.3.0.dev0'),
    binaryAs: info.family === 'rdf' || data,
    junctionAsEdges: info.family === 'graph' && data,
    cypherDialect: s.format === 'cypher',
    ossie: s.format === 'ossie',
  }
}

/** The names ticked in the table list. */
export function chosenTables(s: FormState, all: Array<{ name: string; view: boolean }>): string[] {
  return all.filter((t) => (s.tables === null ? !t.view : s.tables.includes(t.name))).map((t) => t.name)
}

/** The request for a state. `all`: the tables and views the page lists (at least one is ticked). */
export function toRequest(
  s: FormState,
  all: Array<{ name: string; view: boolean }>,
  /** suggested relations chosen for this export */
  inferred: KnowledgeGraphRequest['inferred'] = [],
): KnowledgeGraphRequest {
  const info = formatInfo(s.format)
  return {
    // [] asks for every table; a list names tables and views alike
    tables: s.tables === null ? [] : chosenTables(s, all),
    includeViews: false,
    format: s.format,
    content: info.data ? s.content : 'schema',
    serialization: s.serialization,
    baseIri: s.baseIri.trim(),
    tinyintAsBoolean: s.tinyintAsBoolean,
    binaryAs: s.binaryAs,
    junctionAsEdges: s.junctionAsEdges,
    cypherDialect: s.cypherDialect,
    ossieVersion: s.ossieVersion,
    ossieSyntax: s.ossieSyntax,
    inferred,
  }
}
