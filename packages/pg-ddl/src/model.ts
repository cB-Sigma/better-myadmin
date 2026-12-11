/**
 * What a catalog snapshot holds: one entry per object that a script has to create, with the facts
 * the generator needs and nothing rendered yet. Definitions the server can print itself
 * (pg_get_viewdef, pg_get_indexdef, pg_get_constraintdef, pg_get_functiondef, pg_get_triggerdef,
 * pg_get_ruledef, pg_get_statisticsobjdef, pg_get_expr) are kept as the server's text.
 */

/** One privilege of one aclitem (aclexplode), in the order the server stores them. */
export interface AclEntry {
  grantor: string
  /** null: PUBLIC */
  grantee: string | null
  privilege: string
  grantable: boolean
}

/** A comment as the server identifies its object (pg_identify_object). */
export interface CommentEntry {
  /** e.g. `table`, `table column`, `function`, `table constraint`, `domain constraint` */
  type: string
  /** quoted and qualified by the server, e.g. `app.customers.full_name`, `name on app.t` */
  identity: string
  text: string
}

export type ObjectKind =
  | 'schema'
  | 'extension'
  | 'collation'
  | 'foreignDataWrapper'
  | 'server'
  | 'userMapping'
  | 'type'
  | 'function'
  | 'accessMethod'
  | 'operator'
  | 'operatorFamily'
  | 'operatorClass'
  | 'transform'
  | 'language'
  | 'conversion'
  | 'textSearchParser'
  | 'textSearchTemplate'
  | 'cast'
  | 'textSearchDictionary'
  | 'textSearchConfiguration'
  | 'sequence'
  | 'table'
  | 'view'
  | 'materializedView'
  | 'constraint'
  | 'index'
  | 'statistics'
  | 'rule'
  | 'trigger'
  | 'policy'
  | 'publication'
  | 'defaultPrivileges'
  | 'systemPrivileges'
  | 'eventTrigger'

interface Base {
  /** `<catalog>:<oid>`, e.g. `pg_class:16402`: the object's identity inside one snapshot */
  key: string
  kind: ObjectKind
  /** null for objects that live outside schemas */
  schema: string | null
  name: string
  owner?: string | null
  /** the stored ACL; null when it was never changed */
  acl?: AclEntry[] | null
  /** what the ACL is when it was never changed (acldefault for the owner) */
  defaultAcl?: AclEntry[]
  comments: CommentEntry[]
  /** keys of the objects that must exist first */
  deps: string[]
}

export interface SchemaObject extends Base {
  kind: 'schema'
}

export interface ExtensionObject extends Base {
  kind: 'extension'
}

export interface CollationObject extends Base {
  kind: 'collation'
  provider: 'c' | 'i' | 'b' | 'd'
  deterministic: boolean
  collate: string | null
  ctype: string | null
  locale: string | null
  rules: string | null
}

export interface ForeignDataWrapperObject extends Base {
  kind: 'foreignDataWrapper'
  handler: string | null
  validator: string | null
  options: string[]
}

export interface ServerObject extends Base {
  kind: 'server'
  wrapper: string
  type: string | null
  version: string | null
  options: string[]
}

export interface UserMappingObject extends Base {
  kind: 'userMapping'
  /** null: PUBLIC */
  user: string | null
  server: string
  options: string[]
}

export interface CompositeAttribute {
  name: string
  type: string
  collation: string | null
}

export interface TypeObject extends Base {
  kind: 'type'
  /** e enum, d domain, c composite, r range, b base, s shell (declared, never defined) */
  variety: 'e' | 'd' | 'c' | 'r' | 'b' | 's'
  /** a base type's definition, as `NAME = value` pairs (an empty value: the name alone) */
  baseOptions: Array<[string, string]>
  labels: string[]
  attributes: CompositeAttribute[]
  baseType: string | null
  notNull: boolean
  defaultExpr: string | null
  collation: string | null
  /** the name of a domain's not-null constraint (PostgreSQL 17+) */
  notNullName: string | null
  /** domain constraints: name and pg_get_constraintdef */
  constraints: Array<{ name: string; def: string; validated: boolean }>
  subtype: string | null
  subtypeOpclass: string | null
  canonical: string | null
  subtypeDiff: string | null
  multirangeName: string | null
}

export interface AggregateDetails {
  arguments: string
  options: Array<[string, string]>
}

export interface FunctionObject extends Base {
  kind: 'function'
  /** f function, p procedure, a aggregate, w window */
  variety: 'f' | 'p' | 'a' | 'w'
  /** pg_get_function_identity_arguments */
  identityArguments: string
  /** pg_get_functiondef; null for an aggregate */
  def: string | null
  aggregate: AggregateDetails | null
}

export interface OperatorObject extends Base {
  kind: 'operator'
  left: string | null
  right: string | null
  procedure: string
  commutator: string | null
  negator: string | null
  restrict: string | null
  join: string | null
  hashes: boolean
  merges: boolean
}

export interface AccessMethodObject extends Base {
  kind: 'accessMethod'
  /** t table, i index */
  type: 't' | 'i'
  handler: string
}

/** One operator or support function of an operator class or family, as the statement names it. */
export interface OperatorClassMember {
  /** `OPERATOR 1 =(integer,integer)`, `FUNCTION 1 (integer, integer) btint4cmp(integer,integer)` */
  text: string
}

export interface OperatorFamilyObject extends Base {
  kind: 'operatorFamily'
  accessMethod: string
  /** the members that belong to no operator class */
  members: OperatorClassMember[]
}

export interface OperatorClassObject extends Base {
  kind: 'operatorClass'
  accessMethod: string
  isDefault: boolean
  forType: string
  family: string
  storage: string | null
  members: OperatorClassMember[]
}

export interface TransformObject extends Base {
  kind: 'transform'
  type: string
  language: string
  fromSql: string | null
  toSql: string | null
}

export interface LanguageObject extends Base {
  kind: 'language'
  trusted: boolean
  handler: string
  inline: string | null
  validator: string | null
}

export interface ConversionObject extends Base {
  kind: 'conversion'
  isDefault: boolean
  from: string
  to: string
  func: string
}

/** A text search parser or template: the functions it is made of, as `NAME = function` pairs. */
export interface TextSearchPartObject extends Base {
  kind: 'textSearchParser' | 'textSearchTemplate'
  functions: Array<[string, string]>
}

export interface CastObject extends Base {
  kind: 'cast'
  source: string
  target: string
  /** regprocedure text; null without a function */
  func: string | null
  /** e explicit, a assignment, i implicit */
  context: 'e' | 'a' | 'i'
  /** f function, i inout, b binary-coercible */
  method: 'f' | 'i' | 'b'
}

export interface TextSearchDictionaryObject extends Base {
  kind: 'textSearchDictionary'
  template: string
  options: string | null
}

export interface TextSearchConfigurationObject extends Base {
  kind: 'textSearchConfiguration'
  parser: string
  /** token alias → dictionaries, in order */
  mappings: Array<{ token: string; dictionaries: string[] }>
}

export interface SequenceOptions {
  type: string
  start: string
  increment: string
  min: string
  max: string
  cache: string
  cycle: boolean
}

export interface SequenceObject extends Base, SequenceOptions {
  kind: 'sequence'
  unlogged: boolean
  ownedBy: { schema: string; table: string; column: string; tableKey: string } | null
}

export interface ColumnIdentity extends SequenceOptions {
  /** a ALWAYS, d BY DEFAULT */
  generation: 'a' | 'd'
  /** the sequence's own persistence */
  unlogged: boolean
  sequenceSchema: string
  sequenceName: string
}

export interface Column {
  name: string
  type: string
  collation: string | null
  notNull: boolean
  /** PostgreSQL 18+: the not-null constraint, when it is a valid one */
  notNullConstraint: { name: string; noInherit: boolean; local: boolean } | null
  defaultExpr: string | null
  /** '' none, s stored, v virtual */
  generated: '' | 's' | 'v'
  identity: ColumnIdentity | null
  /** declared in this table (false: only inherited) */
  local: boolean
  inherited: boolean
  /** set only when it differs from the type's own storage */
  storage: string | null
  compression: string | null
  statistics: number | null
  options: string[]
  fdwOptions: string[]
  acl: AclEntry[] | null
}

export interface TableParent {
  schema: string
  name: string
  key: string
  /** the parent's columns, when the parent itself is not part of the snapshot */
  columns?: Array<Pick<Column, 'name' | 'defaultExpr' | 'generated' | 'notNull'>>
}

export interface TableObject extends Base {
  kind: 'table'
  /** r table, p partitioned table, f foreign table */
  relkind: 'r' | 'p' | 'f'
  unlogged: boolean
  columns: Column[]
  /** valid CHECK constraints; `local` false: it comes from a parent */
  checks: Array<{ name: string; def: string; local: boolean }>
  parents: TableParent[]
  isPartition: boolean
  partitionBound: string | null
  partitionKey: string | null
  ofType: string | null
  accessMethod: string | null
  options: string[]
  toastOptions: string[]
  rowSecurity: boolean
  forceRowSecurity: boolean
  /** d default, n nothing, f full, i index */
  replicaIdentity: 'd' | 'n' | 'f' | 'i'
  server: string | null
  foreignOptions: string[]
  /** objects that only the column defaults need: a default can be set after the table exists */
  defaultDeps: string[]
  /** objects that only the CHECK constraints need */
  checkDeps: string[]
}

export interface ViewObject extends Base {
  kind: 'view' | 'materializedView'
  /** pg_get_viewdef, without the final semicolon */
  def: string
  options: string[]
  accessMethod: string | null
  populated: boolean
  /** names and types, for the placeholder a view in a dependency loop is first created as */
  columns: Array<{
    name: string
    type: string
    collation: string | null
    defaultExpr: string | null
    storage: string | null
    compression: string | null
    statistics: number | null
    options: string[]
  }>
}

export interface ConstraintObject extends Base {
  kind: 'constraint'
  /** p primary key, u unique, x exclusion, f foreign key, c check, n not null */
  variety: 'p' | 'u' | 'x' | 'f' | 'c' | 'n'
  tableSchema: string
  tableName: string
  tableKey: string
  tableIsPartitioned: boolean
  def: string
  /** the index of a key constraint */
  indexName: string | null
  /**
   * The storage parameters of that index (`reloptions`, as `key=value`): the WITH (…) of the
   * constraint, which the server's own definition text leaves out. Absent or empty: none.
   */
  indexOptions?: string[]
  parentIndex: { schema: string; name: string } | null
  clustered: boolean
  replicaIdentity: boolean
}

export interface IndexObject extends Base {
  kind: 'index'
  tableSchema: string
  tableName: string
  tableKey: string
  /** pg_get_indexdef */
  def: string
  parentIndex: { schema: string; name: string } | null
  clustered: boolean
  replicaIdentity: boolean
}

export interface StatisticsObject extends Base {
  kind: 'statistics'
  def: string
  target: number | null
}

export interface RuleObject extends Base {
  kind: 'rule'
  tableSchema: string
  tableName: string
  def: string
  /** O origin (default), D disabled, R replica, A always */
  enabled: string
}

export interface TriggerObject extends Base {
  kind: 'trigger'
  tableSchema: string
  tableName: string
  /** pg_get_triggerdef; null for a partition's copy of its parent's trigger, kept for its state */
  def: string | null
  /** the trigger of the parent this one is the copy of */
  parentKey: string | null
  enabled: string
}

export interface PolicyObject extends Base {
  kind: 'policy'
  tableSchema: string
  tableName: string
  /** '*' all, r select, a insert, w update, d delete */
  command: string
  permissive: boolean
  /** empty: PUBLIC */
  roles: string[]
  using: string | null
  withCheck: string | null
}

export interface PublicationObject extends Base {
  kind: 'publication'
  /** false: only the membership of the relation that was asked for; the publication is not created */
  create: boolean
  allTables: boolean
  allSequences: boolean
  publish: string[]
  viaRoot: boolean
  /** PostgreSQL 18+: n none, s stored */
  generatedColumns: string | null
  tables: Array<{ schema: string; name: string; columns: string[] | null; where: string | null }>
  schemas: string[]
}

export interface DefaultPrivilegesObject extends Base {
  kind: 'defaultPrivileges'
  role: string
  /** r tables, S sequences, f functions, T types, n schemas, L large objects */
  objectType: string
  entries: AclEntry[]
  /** what applies without this entry; empty for an entry of one schema */
  defaults: AclEntry[]
}

/** Privileges on something the server came with (a catalog table, a built-in function) that were changed. */
export interface SystemPrivilegesObject extends Base {
  kind: 'systemPrivileges'
  /** what GRANT names, e.g. `TABLE pg_catalog.pg_authid` */
  target: string
  column: string | null
}

export interface EventTriggerObject extends Base {
  kind: 'eventTrigger'
  event: string
  tags: string[]
  func: string
  enabled: string
}

export type DbObject =
  | SchemaObject
  | ExtensionObject
  | CollationObject
  | ForeignDataWrapperObject
  | ServerObject
  | UserMappingObject
  | TypeObject
  | FunctionObject
  | OperatorObject
  | AccessMethodObject
  | OperatorFamilyObject
  | OperatorClassObject
  | TransformObject
  | LanguageObject
  | ConversionObject
  | TextSearchPartObject
  | CastObject
  | TextSearchDictionaryObject
  | TextSearchConfigurationObject
  | SequenceObject
  | TableObject
  | ViewObject
  | ConstraintObject
  | IndexObject
  | StatisticsObject
  | RuleObject
  | TriggerObject
  | PolicyObject
  | PublicationObject
  | DefaultPrivilegesObject
  | SystemPrivilegesObject
  | EventTriggerObject

/** What the snapshot could not represent; the script says so in a comment. */
export interface Skipped {
  kind: string
  identity: string
  reason: string
}

export interface Snapshot {
  /** server_version_num, e.g. 170004 */
  versionNum: number
  database: string
  /** what was asked for: everything, some schemas, or one relation with what hangs on it */
  scope: 'database' | 'schemas' | 'relation'
  objects: DbObject[]
  skipped: Skipped[]
}
