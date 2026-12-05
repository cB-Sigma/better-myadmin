import { z } from 'zod'

/**
 * Database → Knowledge graph (BetterMyAdmin-only, parity exception X66;
 * docs/features/05-database-level.md): the database as an ontology or a knowledge graph, in the
 * RDF family (OWL, RDFS, SHACL, R2RML), as a property graph (Cypher, GraphML, GEXF, CSV, JSON,
 * DOT) or as an Apache Ossie semantic model (formerly OSI). The generators are in
 * packages/graph-export.
 */
export const KG_RDF_FORMATS = ['owl', 'rdfs', 'shacl', 'r2rml'] as const
export const KG_GRAPH_FORMATS = ['cypher', 'graphml', 'gexf', 'csv', 'jgf', 'cytoscape', 'dot'] as const
export const KG_SEMANTIC_FORMATS = ['ossie'] as const
/** Apache Ossie core specification: the released version and the draft in development */
export const KG_OSSIE_VERSIONS = ['0.1.1', '0.3.0.dev0'] as const
export const KG_SERIALIZATIONS = ['turtle', 'ntriples', 'rdfxml', 'jsonld'] as const

export const KnowledgeGraphRequest = z.object({
  /** the tables to export; empty: every table (and every view with `includeViews`) */
  tables: z.array(z.string()).default([]),
  includeViews: z.boolean().default(false),
  format: z.enum([...KG_RDF_FORMATS, ...KG_GRAPH_FORMATS, ...KG_SEMANTIC_FORMATS]).default('owl'),
  /** `schema`: the ontology / the graph of the schema; `data`: the rows too */
  content: z.enum(['schema', 'data']).default('schema'),
  /** RDF family */
  serialization: z.enum(KG_SERIALIZATIONS).default('turtle'),
  baseIri: z.string().max(2000).default(''),
  tinyintAsBoolean: z.boolean().default(false),
  binaryAs: z.enum(['hex', 'base64']).default('hex'),
  /** property graphs */
  junctionAsEdges: z.boolean().default(true),
  cypherDialect: z.enum(['neo4j', 'memgraph', 'opencypher']).default('neo4j'),
  /** Ossie semantic model */
  ossieVersion: z.enum(KG_OSSIE_VERSIONS).default('0.1.1'),
  ossieSyntax: z.enum(['yaml', 'json']).default('yaml'),
})
export type KnowledgeGraphRequest = z.output<typeof KnowledgeGraphRequest>

export interface KnowledgeGraphTable {
  name: string
  view: boolean
  /** TABLE_ROWS: approximate for InnoDB; null for a view */
  rows: number | null
  columns: number
  /** has a primary key, or a unique key without NULLs that identifies its rows */
  keyed: boolean
  /** two references and nothing else: a property graph writes its rows as edges */
  junction: boolean
}

/** GET …/databases/:db/knowledge-graph */
export interface KnowledgeGraphPageResponse {
  db: string
  /** sorted by name; tables and views the user can see */
  tables: KnowledgeGraphTable[]
  /** relations between those tables (foreign keys and internal relations) */
  relations: number
  /** the base IRI used when the request gives none */
  defaultBaseIri: string
}

/** POST …/knowledge-graph/preview */
export interface KnowledgeGraphPreviewResponse {
  fileName: string
  /** the start of the file (of each file, for the CSV archive) */
  text: string
  /** more follows in the real export */
  truncated: boolean
  warnings: string[]
}

/** POST …/knowledge-graph/export: the id of the one-shot download */
export interface KnowledgeGraphExportResponse {
  id: string
  fileName: string
  mimeType: string
  warnings: string[]
}
