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
  /**
   * No field beyond `fields` can exist; false for a container that takes any field. Absent: true
   * when `provenance` is 'declared', false otherwise.
   */
  closed?: boolean
  comment: string | null
  fields: FieldDescription[]
  /** Primary and unique keys. */
  keys: KeyDescription[]
  indexes: IndexDescription[]
  /** References to other containers; engines without them return []. */
  relations: RelationDescription[]
  /** References from other containers to this one, each with its `source`; [] when the engine has none. */
  referencedBy: RelationDescription[]
  /** Conditions every record must meet (CHECK constraints, a collection's validator); [] when none. */
  checks: CheckDescription[]
  rowEstimate: { value: number; quality: 'exact' | 'estimated' } | null
  features: readonly string[]
  /** Engine-specific facts the engine's own pages read (owner, storage, sizes). */
  native?: Record<string, unknown>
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
  /** The engine's own key of every container, not a declaration of this one (`_id`, a row id). */
  system?: boolean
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
  /**
   * When the reference is checked: null with each statement, never later; 'immediate' with each
   * statement unless the transaction defers it; 'deferred' when the transaction ends.
   */
  deferrable: 'immediate' | 'deferred' | null
  /** The container that holds the reference; given in `referencedBy`. */
  source?: ObjectRef
  native?: Record<string, unknown>
}

export interface CheckDescription {
  name: string | null
  /** The condition as the engine prints it. */
  expression: string
  native?: Record<string, unknown>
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
  /**
   * The fields whose value was cut by `BrowseRequest.truncate`; absent when none was. Such a value
   * is the beginning of the real one and must not be written back: the whole value comes from `get`.
   */
  truncated?: readonly FieldPath[]
  /** A tabular page: the fields this record does not have (their cells are null); absent when it has all. */
  absent?: readonly FieldPath[]
}

export const COUNT_MODES = ['auto', 'exact', 'estimate'] as const
export type CountMode = (typeof COUNT_MODES)[number]

export interface Count {
  value: number
  quality: 'exact' | 'estimated' | 'unknown'
}

export interface ApplyOptions {
  /**
   * Return each inserted or updated record as stored (defaults, generated values and triggers
   * applied). Capability `edit.returning`; ignored without it.
   */
  returning?: boolean
}

export interface ApplyResult {
  /** 'all': one transaction. 'each': changes are applied one by one. */
  atomicity: 'all' | 'each'
  /** One per change, in order. */
  results: {
    affected: number
    /** The identity of the record after the change; null for a delete or when it cannot be addressed. */
    id: RecordId | null
    /** With `ApplyOptions.returning`: the record as stored. */
    record?: RecordData
    error?: EngineError
  }[]
  executed: NativeQuery[]
}

/** One field of the insert form: what it gets when nothing is entered, and whether it may be entered. */
export interface InsertFormField {
  path: FieldPath
  nativeType: string
  nullable: boolean | null
  /** The default as the engine prints it (an expression, not a value); null when there is none. */
  default: string | null
  /** The engine numbers the field: 'always' takes no value, 'by-default' takes one when given. */
  identity: 'always' | 'by-default' | null
  /** Computed from other fields, never entered. */
  generated: boolean
  /** What the form starts with: 'default' leaves the field out, 'null' sets null, 'value' needs input. */
  initial: 'default' | 'null' | 'value'
  /** False for a field the form must not offer for input. */
  editable: boolean
  native?: Record<string, unknown>
}

export interface InsertForm {
  container: ObjectRef
  /** In the container's field order; [] for a container without declared fields. */
  fields: InsertFormField[]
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

export interface TypeFunction {
  /** As shown and as sent back: 'NOW()', 'gen_random_uuid()', 'md5'. */
  name: string
  /** True: applied to the entered value (`md5(value)`). False: stands in place of a value (`NOW()`). */
  takesValue: boolean
}

export interface TypeInfo {
  nativeType: string
  rep: Representation
  editor: (typeof TYPE_EDITORS)[number]
  /** Filter operators of the search form and the grid filter, in display order. */
  operators: readonly { op: string; label: string; operands: 0 | 1 | 2 | 'list' }[]
  /** Functions the insert form offers for this type, by the name `FieldValue.fn` takes. */
  functions: readonly TypeFunction[]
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
  /** Carried with the values and never shown (the name a record was read with). */
  hidden?: boolean
  /** Set when the object is created; shown afterwards, and cannot be changed. */
  fixed?: boolean
}
