import type { Cell, CellMap } from './cell.ts'
import type { RecordId } from './change.ts'
import type { EngineError } from './errors.ts'
import type { FieldPath, Filter } from './filter.ts'
import type { ColumnMeta, NativeQuery, Representation, ValueKinds } from './query.ts'
import type { ObjectRef } from './ref.ts'

/**
 * The data that crosses engine ports: plain JSON, so an engine can run in another process
 * (docs/architecture/18-multi-engine.md). Nothing here is specific to one query language.
 */

/**
 * The icon keys a tree node carries: a fixed vocabulary a client maps to its own drawings. An
 * engine uses a key of this list and no other; a kind without a drawing of its own is 'object'.
 */
export const TREE_ICONS = [
  'server',
  'database',
  'schema',
  'group',
  'table',
  'view',
  'matview',
  'foreign-table',
  'collection',
  'sequence',
  'function',
  'procedure',
  'type',
  'column',
  'index',
  'trigger',
  'role',
  'extension',
  'object',
] as const
export type TreeIcon = (typeof TREE_ICONS)[number]

/** What a list shows beside a name, where the engine has it without reading the records. */
export interface NodeFacts {
  owner?: string | null
  comment?: string | null
  /** Records, from the engine's statistics; null when nothing is known. */
  rows?: number | null
  /** Stored size in bytes, as text (it may exceed 2^53); null when the login may not ask. */
  bytes?: string | null
  /** Of a database: the encoding and the collation its text is stored and ordered by. */
  encoding?: string | null
  collation?: string | null
  /**
   * The engine's own facts of the node, by name, that no member above says (a SQLite file's page
   * size, journal mode, `user_version`). The pages show them as they are, under their names: an
   * Info tab of a database or schema that has any.
   */
  native?: Readonly<Record<string, string | number | boolean | null>>
}

/** A node of the sidebar tree, loaded lazily. */
export interface TreeNode {
  ref: ObjectRef
  /** Engine-defined: 'database', 'schema', 'table', 'sequence', 'role', 'group', … */
  kind: string
  label: string
  /** One of {@link TREE_ICONS}. */
  icon: string
  hasChildren: boolean
  /** Object scope: what can be done with this node ('browse', 'rename', 'drop', 'create-child:table'). */
  features: readonly string[]
  badges?: readonly { text: string; title?: string }[]
  /** Paging of the children list. */
  page?: { pos: number; total: number | null }
  /**
   * A heading over the children of some kinds (`ChildrenRequest.grouped`): `ref` is the parent's,
   * `kind` is 'group', and the children are what `children(parent, { kinds })` answers.
   */
  group?: { kinds: readonly string[]; count: number }
  /** With `ChildrenRequest.facts`: owner, comment, size and row estimate, as far as the engine has them. */
  facts?: NodeFacts
  /** In a search result: what matched, when it was not the name. */
  match?: 'name' | 'comment'
  /**
   * The object this node stands for, when it is a name for another one (a synonym, an alias): a
   * client that opens the node opens the target, whose kind may be a record container while the
   * node's own is not. Absent or null: the node is what it names.
   */
  target?: ObjectRef | null
  /**
   * What the engine has a form for (`ObjectKindSpec.actions`): of an object 'alter' and 'drop' as
   * its kind has them, of a heading 'create' when the kind under it can be created. Set by the
   * application from the engine's object kinds; whether the login may is in `features` and, in
   * the end, the server's answer.
   */
  actions?: readonly string[]
}

export interface ChildrenRequest {
  /** Only children of these kinds; all kinds when absent. */
  kinds?: readonly string[]
  /** A name filter typed into the tree. */
  search?: string
  pos: number
  limit: number
  /**
   * Where the children are of several kinds: one heading per kind with its count
   * (`TreeNode.group`) instead of the children. An engine without headings answers the children.
   */
  grouped?: boolean
  /** Also `TreeNode.facts`. */
  facts?: boolean
}

/** What `Catalog.search` takes. */
export interface SearchRequest {
  text: string
  kinds?: string[]
  limit: number
  /** Skip this many matches (paging). */
  pos?: number
  /** Also parts of containers (columns, indexes, triggers), whatever `kinds` says. */
  parts?: boolean
  /** Also match the comment of an object. */
  comments?: boolean
}

/** A database, a namespace or a container as a page scope: what it is and what can be done with it. */
export interface ScopeSummary {
  ref: ObjectRef
  kind: string
  label: string
  features: readonly string[]
  facts: NodeFacts
}

/** A trigger of a container. */
export interface TriggerDescription {
  name: string
  /** 'before', 'after', 'instead of'; null when the engine does not say. */
  timing: string | null
  /** 'insert', 'update', 'delete', 'truncate'. */
  events: readonly string[]
  /** Per row; false per statement. */
  forEachRow: boolean
  enabled: boolean
  /** The routine it calls, as the engine prints it; null when the body is the trigger's own. */
  routine: string | null
  /** The statement that creates it. */
  definition: string | null
  comment: string | null
  native?: Record<string, unknown>
}

/** How a container is split into partitions, or of which container it is one. */
export interface PartitioningDescription {
  /** 'range', 'list', 'hash'; null for a container that is a partition and has none of its own. */
  strategy: string | null
  /** The partition key as the engine prints it. */
  key: string | null
  /** The container this one is a partition of, and the values it holds. */
  parent: ObjectRef | null
  bound: string | null
  /** Its partitions, each with the values it holds. */
  children: { ref: ObjectRef; bound: string | null }[]
}

/** Stored size and placement of a container; a member is null when the engine has no such fact. */
export interface StorageDescription {
  owner: string | null
  /** 'permanent', 'unlogged', 'temporary'. */
  persistence: string | null
  tablespace: string | null
  /** The engine or access method the records are stored by. */
  method: string | null
  /** Bytes as text; null when the login may not ask. */
  totalBytes: string | null
  dataBytes: string | null
  indexBytes: string | null
  options: readonly string[]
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
  /** Absent when the engine does not report them; [] when the container has none. */
  triggers?: TriggerDescription[]
  /** null: neither partitioned nor a partition. */
  partitioning?: PartitioningDescription | null
  /** Containers whose fields this one inherits, and those that inherit its fields (partitions are not repeated). */
  inheritance?: { parents: ObjectRef[]; children: ObjectRef[] }
  storage?: StorageDescription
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
  /**
   * The engine numbers the field: 'always' takes no value, 'by-default' takes one when given,
   * 'on-request' takes one only in an insert that says so (`InsertChange.explicitIdentity`,
   * capability `edit.explicitIdentity`) and refuses it otherwise.
   */
  identity?: IdentityKind | null
  /** Of a generated field: 'stored' or 'virtual', and its expression. */
  generatedKind?: 'stored' | 'virtual' | null
  generationExpression?: string | null
  /** The object of the field's type (of its elements, for an array), when it is one the user defined. */
  typeRef?: ObjectRef | null
  /** Engine-specific attributes the engine's own pages read. */
  native: Record<string, unknown>
}

export const IDENTITY_KINDS = ['always', 'by-default', 'on-request'] as const
export type IdentityKind = (typeof IDENTITY_KINDS)[number]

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
   * When the reference is checked. null: with each statement and never later, either because the
   * reference was declared so or because the engine has no deferred checks at all (the two are the
   * same to a caller: a change set must be applied in an order that holds after every change).
   * 'immediate': with each statement unless the transaction defers it. 'deferred': when the
   * transaction ends.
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
  /**
   * True when nothing fixes the order of the records: the request gave no sort and the container
   * has no key (or other order of its own) the engine could fall back on. Pages of such a request
   * may then repeat or miss records when the container changes between them, or even when it does
   * not. Absent: the order is the request's, or one the engine repeats.
   */
  unstableOrder?: boolean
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
  /**
   * What the record's version was when it was read, where the container keeps one (capability
   * `edit.version`; SQL Server's `rowversion`, a document's revision). Opaque; sent back as
   * `UpdateChange.version` or `DeleteChange.version`, the change then applies only to the record as
   * it was read. Absent when the container keeps no version.
   */
  version?: string
}

export const COUNT_MODES = ['auto', 'exact', 'estimate'] as const
export type CountMode = (typeof COUNT_MODES)[number]

export interface Count {
  value: number
  quality: 'exact' | 'estimated' | 'unknown'
  /**
   * Of a count that chose by itself (`auto`): up to how many expected records it is taken exactly.
   * Set by the caller that gave the engine that limit; absent when the mode was asked for.
   */
  exactLimit?: number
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
    /**
     * With an `error` of kind `conflict` on an update or a delete: the change matched no record,
     * because the record is no longer what the identity was read from (it was changed or removed
     * since). A client offers to read the records again. Absent for any other failure.
     */
    stale?: true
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
  /** As `FieldDescription.identity`. */
  identity: IdentityKind | null
  /** Computed from other fields, never entered. */
  generated: boolean
  /** What the form starts with: 'default' leaves the field out, 'null' sets null, 'value' needs input. */
  initial: 'default' | 'null' | 'value'
  /** False for a field the form must not offer for input. */
  editable: boolean
  /** As `FieldDescription.typeRef`. */
  typeRef?: ObjectRef | null
  /** As `ColumnMeta.valueKinds`: what the field takes beside values of its own type. */
  valueKinds?: ValueKinds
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
  /**
   * For an engine whose fields hold values of more kinds than the field's type says (SQLite: any
   * storage class in any column that is not STRICT): the tags of the `TaggedCell`s a field of this
   * type can hold and take beside plain text, which is a value of the type's own kind. A cell
   * `{ t: 'integer', v: '5' }` is the whole number 5 where the field's own kind would make '5' text.
   * Absent: a value is plain text, bytes or null, as the type says.
   */
  valueTags?: readonly string[]
  /** A spatial type's declaration: what an editor must keep to when it writes a value. */
  spatial?: SpatialTypeFacts
  /**
   * Values of the type are made by functions of the engine, not typed (a raster, a topology
   * element): forms show them without an editor, and this says why.
   */
  readOnly?: string
}

export interface SpatialTypeFacts {
  /** 'POINT', 'MULTIPOLYGON', … without a dimension suffix; 'GEOMETRY' when any kind is accepted. */
  subtype: string
  /** The reference system values must be in; 0 when the column does not fix one. */
  srid: number
  dimensions: 'XY' | 'XYZ' | 'XYM' | 'XYZM'
  /** Coordinates are longitude and latitude on the spheroid, distances are metres (`geography`). */
  geodetic: boolean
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
  /** A text field the engine can take apart into the fields of a form and put together again. */
  parts?: DefinitionPartsSpec
}

// ── Spatial values ─────────────────────────────────────────────────────────────────────────────

/** What had to be done to a stored value before a flat map can draw it. Nothing stored changes. */
export const SPATIAL_NOTES = [
  /** Reprojected from its own reference system to WGS 84 (EPSG:4326). */
  'reprojected',
  /** Arcs were replaced by short straight segments. */
  'curves-approximated',
  /** Z and M coordinates were left out. */
  'dimensions-dropped',
  /** The reference system is not known to the server: drawn as plain coordinates. */
  'unknown-srid',
  /** A kind of geometry the viewer has no drawing for (a surface made of faces). */
  'not-drawable',
] as const
export type SpatialNote = (typeof SPATIAL_NOTES)[number]

export interface SpatialDisplayItem {
  /** Two-dimensional WKT with straight segments; null for NULL and for an empty geometry. */
  wkt: string | null
  /** The reference system of `wkt`: 4326, 3857 or 0 (plain coordinates), unless `unknown-srid`. */
  srid: number
  /** The reference system the value is stored in. */
  storedSrid: number
  /** The stored value's type as the engine names it ('MULTIPOLYGON', 'CIRCULARSTRING'); null for NULL. */
  type: string | null
  notes: SpatialNote[]
}

/**
 * How a definition kept as text is offered in parts. The page shows the fields of the shape; the
 * engine reads the text into them (`DdlPort.takeApart`) and writes it from them (`putTogether`, or
 * the parts sent as the field's value, a record, in a change). A field of a shape that an engine's
 * definitions do not have (a deferrable key, where NULLs sort in an index) is absent from its parts
 * and from `choices`, and the page does not show it; one only some engines have (a clustered key)
 * is shown where the parts carry it.
 */
export interface DefinitionPartsSpec {
  /** What the definition is of, which says the fields: 'constraint', 'index-key', 'routine'. */
  shape: string
  /** The choices of the fields that have a fixed set, by field. */
  choices: Readonly<Record<string, readonly { value: string; label: string }[]>>
  /**
   * The parts a new definition starts from, by variant ('' where the shape has one). The blank of
   * a variant also says which fields the engine has (revision 6): a field of the shape that a
   * variant's blank does not carry is one the engine has no words for (SQLite has no INCLUDE, no
   * NOT VALID and no place for the NULLs of an index), and a form does not offer it.
   */
  blank: Readonly<Record<string, DefinitionParts>>
}

/** The parts of a definition: plain data, by field. */
export type DefinitionParts = { readonly [field: string]: unknown }

/**
 * The attributes of an account the accounts pages know, in the role model they speak (revision 6).
 * An engine names those it has (`AccountsPort.attributes`); the pages show and change only those.
 *
 *   login            may connect (a role that may not is a group)
 *   superuser … bypassRls   PostgreSQL's role attributes; SQL Server's superuser, createDb and
 *                    createRole are the memberships of sysadmin, dbcreator and securityadmin
 *   connectionLimit, validUntil, password, comment, memberOf   what a role is created with
 *   checkPolicy, checkExpiration   SQL Server: the login's password follows the system's policy,
 *                    and expires under it
 *   defaultDatabase  the database a connection starts in
 */
export const ACCOUNT_ATTRIBUTES = [
  'login',
  'superuser',
  'createDb',
  'createRole',
  'inherit',
  'replication',
  'bypassRls',
  'connectionLimit',
  'validUntil',
  'password',
  'comment',
  'memberOf',
  'checkPolicy',
  'checkExpiration',
  'defaultDatabase',
] as const
export type AccountAttribute = (typeof ACCOUNT_ATTRIBUTES)[number]

/** What an engine without `AccountsPort.attributes` has: PostgreSQL's role model. */
export const ROLE_MODEL_ATTRIBUTES: readonly AccountAttribute[] = ACCOUNT_ATTRIBUTES.slice(0, 12)

export const isAccountAttribute = (v: unknown): v is AccountAttribute =>
  typeof v === 'string' && (ACCOUNT_ATTRIBUTES as readonly string[]).includes(v)
