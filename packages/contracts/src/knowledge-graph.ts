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

/** The two ends of a relation: the columns of the table and the columns they reference, pairwise. */
export const RelationRef = z.object({
  table: z.string().min(1),
  columns: z.array(z.string().min(1)).min(1).max(16),
  refTable: z.string().min(1),
  refColumns: z.array(z.string().min(1)).min(1).max(16),
})
export type RelationRef = z.output<typeof RelationRef>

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
  /**
   * Suggested relations chosen for this export (not declared as foreign keys, not saved as
   * internal relations): written like the other relations and marked as inferred in the file.
   */
  inferred: z
    .array(z.lazy(() => RelationRef))
    .max(1000)
    .default([]),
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

// ------------------------------------------------------------------ suggested relations

/**
 * A relation that is not declared as a foreign key, found by fixed rules from the joins of
 * recorded statements, the names and types of the columns, and a bounded check of the values
 * (packages/graph-export/src/infer; docs/features/05-database-level.md).
 */
export interface RelationSuggestion {
  /** stable id: the child and parent columns */
  id: string
  table: string
  columns: string[]
  refTable: string
  refColumns: string[]
  confidence: 'high' | 'medium' | 'low'
  /** another parent is as plausible for these columns: none is selected */
  ambiguous: boolean
  /** ticked by default: high or medium, and not ambiguous */
  selected: boolean
  /** the recorded statements that join on these columns: how many distinct ones, how often they ran */
  join: { shapes: number; executions: number } | null
  /** which naming rule matched (`customer_id` → `customers.id`), or null */
  name: 'table_key' | 'id_table' | 'table' | 'same_key' | 'parent' | null
  /** differences between the column types worth telling */
  typeNotes: Array<'signedness' | 'length' | 'width'>
  /** the value check: distinct non-NULL values looked at, how many exist in the parent; null: not checked */
  data: { sampled: number; matched: number; limited: boolean } | null
  /**
   * Why a FOREIGN KEY cannot be offered, or null when it can: `engine` (a table's storage engine has
   * no foreign keys), `partitioned`, `types` (the column types differ), `orphans` (values without a
   * parent), `unchecked` (the values were not checked).
   */
  fkBlocked: 'engine' | 'partitioned' | 'types' | 'orphans' | 'unchecked' | null
}

/** Why some evidence is missing; the other evidence is still used. */
export type SuggestionNotice = 'performance-schema-off' | 'performance-schema-denied' | 'checks-incomplete'

/** GET …/databases/:db/relation-suggestions[?table=] and the answers of its actions */
export interface RelationSuggestionsResponse {
  db: string
  /** when the suggestions were computed (ms since the epoch); null: never */
  computedAt: number | null
  /** the schema changed since, or the result is older than SuggestRelationsInterval */
  stale: boolean
  /** a refresh is running in the background: ask again in a moment */
  refreshing: boolean
  /** internal relations can be saved (the configuration storage has pma__relation) */
  storage: boolean
  /** KnowledgeGraphAutoRelations: high-confidence suggestions are applied to exports without review */
  autoApply: boolean
  /** recorded statements that were read */
  statements: number
  notices: SuggestionNotice[]
  suggestions: RelationSuggestion[]
}

export const RelationSuggestionsSave = z.object({
  relations: z.array(RelationRef).min(1).max(1000),
})
export type RelationSuggestionsSave = z.output<typeof RelationSuggestionsSave>

/** POST …/relation-suggestions/save */
export interface RelationSuggestionsSaveResponse extends RelationSuggestionsResponse {
  /** written to pma__relation */
  saved: number
  /** not saved: relations of several columns (pma__relation holds one column), or no storage */
  notSaved: RelationRef[]
}

export const RelationSuggestionsReject = z.object({
  ids: z.array(z.string().min(1).max(4000)).min(1).max(1000),
  /** false: take the rejection back */
  rejected: z.boolean().default(true),
})
export type RelationSuggestionsReject = z.output<typeof RelationSuggestionsReject>
