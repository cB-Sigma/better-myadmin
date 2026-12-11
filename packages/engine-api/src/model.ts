import type { Cell, CellMap } from './cell.ts'
import type { RecordId } from './change.ts'
import type { EngineError } from './errors.ts'
import type { FieldPath, Filter } from './filter.ts'
import type { ColumnMeta, NativeQuery, Representation } from './query.ts'
import type { ObjectRef } from './ref.ts'

/**
 * The data that crosses engine ports: plain JSON, so an engine can run in another process
 * (docs/architecture/18-multi-engine.md). Nothing here is specific to one query language.
 */

/** A node of the sidebar tree, loaded lazily. */
export interface TreeNode {
  ref: ObjectRef
  /** Engine-defined: 'database', 'schema', 'table', 'sequence', 'role', 'group', … */
  kind: string
  label: string
  /** A name from the UI kit's icon set. */
  icon: string
  hasChildren: boolean
  /** Object scope: what can be done with this node ('browse', 'rename', 'drop', 'create-child:table'). */
  features: readonly string[]
  badges?: readonly { text: string; title?: string }[]
  /** Paging of the children list. */
  page?: { pos: number; total: number | null }
}

export interface ChildrenRequest {
  /** Only children of these kinds; all kinds when absent. */
  kinds?: readonly string[]
  /** A name filter typed into the tree. */
  search?: string
  pos: number
  limit: number
}

export interface CompletionSchema {
  /** Containers of the scope with their field names, for the editor's completion. */
  containers: { ref: ObjectRef; kind: string; fields: string[] }[]
  /** Other names worth completing (functions, keywords the language pack lacks). */
  words: string[]
}

export interface ContainerDescription {
  ref: ObjectRef
  kind: string
  /** 'declared': from the engine's catalogue. 'inferred': sampled from records. 'none'. */
  provenance: 'declared' | 'inferred' | 'none'
  comment: string | null
  fields: FieldDescription[]
  /** Primary and unique keys. */
  keys: KeyDescription[]
  indexes: IndexDescription[]
  /** References to other containers; engines without them return []. */
  relations: RelationDescription[]
  rowEstimate: { value: number; quality: 'exact' | 'estimated' } | null
  features: readonly string[]
}

export interface FieldDescription {
  /** ['total'], or ['address', 'city'] inside a document. */
  path: FieldPath
  nativeType: string
  rep: Representation
  nullable: boolean | null
  /** The engine's expression text. */
  default: string | null
  generated: boolean
  comment: string | null
  /** Engine-specific attributes the engine's own pages read. */
  native: Record<string, unknown>
}

export interface KeyDescription {
  name: string | null
  primary: boolean
  fields: FieldPath[]
}

export interface IndexDescription {
  name: string
  unique: boolean
  /** The engine's name for the index method or type, when it has one. */
  method: string | null
  /** Indexed fields in order; null for an expression. */
  fields: (FieldPath | null)[]
  native: Record<string, unknown>
}

export interface RelationDescription {
  name: string | null
  fields: FieldPath[]
  target: ObjectRef
  targetFields: FieldPath[]
  onUpdate: string | null
  onDelete: string | null
}

export interface BrowseRequest {
  container: ObjectRef
  filter: Filter | null
  sort: readonly { field: FieldPath; dir: 'asc' | 'desc' }[]
  /** Offset paging (`paging.offset`) or cursor paging (`paging.cursor`). */
  page: { offset: number; limit: number } | { after: string | null; limit: number }
  projection?: readonly FieldPath[]
  /** Cut long text and binary values at this many characters; the full value comes from `get`. */
  truncate?: number
}

export interface BrowsePage {
  /** null for records without fixed columns. */
  columns: ColumnMeta[] | null
  records: RecordData[]
  /** The cursor of the next page, with cursor paging. */
  next: string | null
  count: Count | null
}

export interface RecordData {
  /** null when the engine cannot address this record. */
  id: RecordId | null
  /** In column order for a tabular page, by field otherwise. */
  values: Cell[] | CellMap
}

export interface Count {
  value: number
  quality: 'exact' | 'estimated' | 'unknown'
}

export interface ApplyResult {
  /** 'all': one transaction. 'each': changes are applied one by one. */
  atomicity: 'all' | 'each'
  /** One per change, in order. */
  results: { affected: number; id: RecordId | null; error?: EngineError }[]
  executed: NativeQuery[]
}

export interface TypeGroup {
  label: string
  types: { nativeType: string; description?: string }[]
}

export const TYPE_EDITORS = [
  'text',
  'textarea',
  'number',
  'checkbox',
  'date',
  'time',
  'datetime',
  'select',
  'json',
  'binary',
  'geometry',
] as const

export interface TypeInfo {
  nativeType: string
  rep: Representation
  editor: (typeof TYPE_EDITORS)[number]
  /** Filter operators of the search form and the grid filter, in display order. */
  operators: readonly { op: string; label: string; operands: 0 | 1 | 2 | 'list' }[]
  /** Functions the insert form offers for this type. */
  functions: readonly string[]
  enumValues?: readonly string[]
  alignRight: boolean
}

/** A form field described as data: object-kind properties, dump options. */
export interface PropertySpec {
  name: string
  label: string
  type:
    | 'text'
    | 'textarea'
    | 'integer'
    | 'boolean'
    | 'select'
    | 'multiselect'
    | 'type'
    | 'expression'
    | 'list'
  /** Choices of a select; fields of each item of a list. */
  options?: readonly { value: string; label: string }[]
  item?: readonly PropertySpec[]
  required?: boolean
  default?: Cell
  /** Allowed when creating, when altering, or both. */
  on?: readonly ('create' | 'alter')[]
  help?: string
  group?: string
}
