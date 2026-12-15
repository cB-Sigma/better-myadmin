import type { CapabilityKey } from './capabilities.ts'
import type { Cell } from './cell.ts'
import type { Filter } from './filter.ts'
import type {
  AccountAttribute,
  ContainerDescription,
  DefinitionParts,
  PropertySpec,
  SpatialDisplayItem,
} from './model.ts'
import type { Catalog, Session } from './ports.ts'
import type { ColumnMeta, NativeQuery, ResultItem } from './query.ts'
import type { ObjectRef } from './ref.ts'
import type { LoginProvisioner } from './signon.ts'

/**
 * The optional ports (docs/architecture/18-multi-engine.md#feature-ports). An engine has a port or
 * it does not; generic code obtains one with `engine.feature(key)` and handles null.
 *
 * Shared types cover what two engines share and nothing more: a port only one engine has is typed
 * loosely here, and that engine's own pages import its own types.
 */
export interface FeaturePorts {
  /**
   * What the console needs of the engine's query language. An engine with `sqlLanguage` answers this
   * key with the same object without registering it twice.
   */
  queryLanguage: QueryLanguagePort
  sqlLanguage: SqlLanguagePort
  ddl: DdlPort
  /** Reverse-engineered definitions, for an engine that can write them before it can alter anything. */
  definitions: DefinitionsPort
  accounts: AccountsPort
  /** Logins for sign-on, without the account pages. */
  provisioning: LoginProvisioner
  activity: ActivityPort
  settings: SettingsPort
  status: StatusPort
  maintenance: MaintenancePort
  explain: ExplainPort
  nativeDump: NativeDumpPort
  /** MySQL only today: typed by the engine package. */
  replication: unknown
  /** The statements that make one namespace look like another (capability `structure.compare`). */
  compare: ComparePort
  /** Stored spatial values prepared for a map, for an engine whose types include `geometry`. */
  spatial: SpatialPort
  /** Jobs the server runs on a schedule (capability `jobs`; PostgreSQL: pg_cron). */
  jobs: JobsPort
  /** The steps of the normalization wizard (capability `structure.normalize`). */
  normalization: NormalizationPort
}
export type FeatureKey = keyof FeaturePorts
export const FEATURE_KEYS: readonly FeatureKey[] = [
  'queryLanguage',
  'sqlLanguage',
  'ddl',
  'definitions',
  'accounts',
  'provisioning',
  'activity',
  'settings',
  'status',
  'maintenance',
  'explain',
  'nativeDump',
  'replication',
  'compare',
  'spatial',
  'jobs',
  'normalization',
]

// ── SQL as a query language ────────────────────────────────────────────────────────────────────

/**
 * A unit of a script: what the engine executes at once. For most languages that is one statement;
 * for T-SQL it is a batch (the text between two `GO` lines), which may hold several statements,
 * and for a language of commands it is one command. `StatementInfo.single` tells the two apart.
 */
export interface SplitStatement {
  /** The unit without its delimiter. */
  text: string
  /** Offsets of `text` in the script, in UTF-16 code units: `script.slice(start, end) === text`. */
  start: number
  end: number
  /** The script asks for the unit to run this many times in a row (T-SQL's `GO 5`). Absent: once. */
  repeat?: number
}

/**
 * What the engine can tell of a unit of execution (`SplitStatement`) from its text. Of a unit that
 * holds several statements (`single` false): `type` is that of the first, `effect` the strongest of
 * them, `returnsRows` true when any may return rows, and `pageable` is false.
 */
export interface StatementInfo {
  /**
   * The command's name as the engine spells it. SQL engines: upper case and one word, the statement's first keyword ('SELECT', 'INSERT',
   * 'CREATE', 'VACUUM', and 'WITH' for a statement that begins with a WITH clause), under the name
   * the engine's parser gives a command with several spellings (MySQL: 'EXPLAIN' for DESC). '' when
   * the text is empty. What an engine knows beyond it (the kind of object a CREATE makes, the
   * command a WITH clause belongs to) is in `native`; decisions are made on the other members.
   */
  type: string
  returnsRows: boolean
  /** A row limit can be added by `rewrite`. */
  pageable: boolean
  /** Changes data, structure, the session's state, or nothing. */
  effect: 'read' | 'data' | 'structure' | 'session' | 'other'
  /** Must not run inside a transaction block or together with other statements. */
  standalone: boolean
  /**
   * False when the unit holds more than one statement, or the engine cannot tell that it holds one
   * (a T-SQL batch whose statements need no separator). Absent: true. A caller that shows "the
   * statement" of a result, or offers to explain or page it, reads this first.
   */
  single?: boolean
  /** The namespace the statement switches the session to, when it does (`USE db`). */
  switchesTo: ObjectRef | null
  /** The object tree may have changed: the navigation reloads after the statement. */
  reloads: boolean
  /** The one container the statement reads or changes, when it names exactly one and the engine can tell. */
  target: ObjectRef | null
  /** What the engine's parser knows beyond this, for the engine's own pages. */
  native?: Record<string, unknown>
}

/**
 * A record container a statement changes, as `QueryLanguagePort.changes` names it: what a record of
 * the changes made to a container (tracking) is kept from.
 */
export interface StatementChange {
  /** The container, by the names the catalog has for it. Its kind is the engine's best knowledge. */
  container: ObjectRef
  /** 'structure': the container's definition (and what hangs on it: indexes, triggers). 'data': its records. */
  effect: 'structure' | 'data'
  /** The command as the engine spells it, upper case: 'INSERT', 'ALTER TABLE', 'CREATE INDEX'. */
  operation: string
}

export interface LintMessage {
  severity: 'error' | 'warning'
  /** Plain text, never markup. */
  message: string
  /** The piece of the text the message is about, when the engine names one. */
  near: string | null
  /** Offsets in the text, in UTF-16 code units. */
  from: number
  to: number
}

export interface SplitOptions {
  /** The statement delimiter the script starts with, for an engine whose scripts can change it; ';' otherwise. */
  delimiter?: string
}

export interface FormatOptions {
  /** The whole statement on one line. */
  singleLine?: boolean
}

export interface LintOptions {
  /** What the text is the body of, when it is not a whole script: 'routine', 'trigger', 'event'. */
  context?: string
  /** Translations of the engine's own messages, by the engine's message id. */
  messages?: Readonly<Record<string, string>>
}

export interface RewriteOptions {
  /** At most this many rows. */
  limit?: number
  /** Skipping this many; 0 when absent. Goes with `limit`: an offset without one is not rewritten. */
  offset?: number
  /** Replace the order of the result with this one; `column` is a column of the result. */
  orderBy?: readonly { column: string; dir: 'asc' | 'desc' }[]
}

/**
 * `format` and `lint` are members an engine may not have (capabilities `query.format`,
 * `query.lint`): absent, never a function that throws.
 */
export interface QueryLanguagePort {
  /** The language this port reads: a `QueryLanguage.id` of the descriptor. Absent: the first one. */
  readonly language?: string
  /** The units of a script in order (statements, or batches for a language that runs batches), empty ones left out. */
  split(text: string, s: Session, opts?: SplitOptions): SplitStatement[]
  classify(statement: string, s: Session): StatementInfo
  /**
   * The statement with a row limit, an offset or another order; null when the statement cannot be
   * rewritten that way (it is not a query, it has a clause the rewrite would change the meaning of,
   * or the engine has no rewrite for one of the options). With no option set, the statement itself.
   */
  rewrite(statement: string, opts: RewriteOptions, s: Session): string | null
  /**
   * A statement that answers one row with one value: the number of rows `statement` returns. null
   * when the statement is not one `rewrite` could limit. A member an engine may not have.
   */
  countQuery?(statement: string, s: Session): string | null
  /**
   * The statement as it may be written to a log: what it holds of secrets (the operand of a
   * password clause, a secret option) replaced. The same text when it holds none. A member an
   * engine may not have.
   */
  redact?(statement: string, s: Session): string
  format?(text: string, s: Session, opts?: FormatOptions): string
  lint?(text: string, s: Session, opts?: LintOptions): LintMessage[]
  /**
   * The record containers one unit (`SplitStatement`) changes, with what it does to each, as far as
   * its text tells and with names resolved the way the session would resolve them: asked on the
   * session that is about to run the unit, before it runs (a container the unit drops is still
   * there to be found, one it makes is named by where the session would make it). Empty when the
   * unit changes none, or none the engine can name: it answers for what the text says, not for what
   * a routine, a trigger or a rule does when the unit runs. A failure to resolve a name (a session
   * whose transaction has failed) is an empty answer, never a rejection.
   *
   * A member an engine may not have. Without it, statements typed in a console are not attributed
   * to containers; changes made through the data port and the `ddl` port name theirs themselves.
   */
  changes?(statement: string, s: Session): Promise<StatementChange[]>
  /**
   * A filter tree as text of this language (a condition, a query document), complete: values are
   * written as literals with the session's quoting rules. Asynchronous, because what an operator
   * means for a field is in the connection's type catalogue.
   */
  compileFilter(filter: Filter, container: ContainerDescription, s: Session): Promise<string>
}

/** SQL on top of it: names and literals as text, and results that are rows of a table. */
export interface SqlLanguagePort extends QueryLanguagePort {
  /**
   * Any name as one quoted identifier. '*' is the identifier named `*`, not the list of all columns.
   * An empty name is no identifier: it throws a RangeError, as does a name the engine cannot store.
   */
  quoteIdentifier(name: string): string
  quoteLiteral(value: string, s: Session): string
  /** The qualified, quoted name of an object. */
  qualify(ref: ObjectRef): string
  /**
   * The single container a result's rows come from, with the fields of one of its keys among the
   * columns: the result is editable. The engine reads the container's keys through `catalog`.
   */
  editableSource(
    statement: string,
    columns: readonly ColumnMeta[],
    s: Session,
    catalog: Catalog,
  ): Promise<ObjectRef | null>
}

// ── Object kinds and their definitions ─────────────────────────────────────────────────────────

export const OBJECT_ACTIONS = ['create', 'alter', 'rename', 'drop', 'comment'] as const
export type ObjectAction = (typeof OBJECT_ACTIONS)[number]

/** An object kind an engine manages, as data the generic list, form and preview pages are driven by. */
export interface ObjectKindSpec {
  /** 'table', 'sequence', 'extension', 'event', 'policy' */
  kind: string
  label: string
  parentKinds: readonly string[]
  actions: readonly ObjectAction[]
  /** The fields of the create and alter form. */
  properties: readonly PropertySpec[]
  /** Switches of the create statement that are no property of the object (install what it needs). */
  createOptions?: readonly PropertySpec[]
  /** Switches of the drop (cascade, force). */
  dropOptions?: readonly PropertySpec[]
  /** The label of a list of such objects ('Indexes'). */
  labelPlural?: string
  /** The catalog kinds whose objects have this form, when not only `kind` (a procedure, a domain). */
  covers?: readonly string[]
}

export interface ObjectSummary {
  ref: ObjectRef
  kind: string
  label: string
  /** Values of the list's columns, by property name. */
  summary: Record<string, Cell>
  features: readonly string[]
}

/** The property values of an object, by `PropertySpec.name`. */
export interface ObjectProperties {
  kind: string
  values: Record<string, Cell>
}

/**
 * What an object is, read from the catalogue and described by itself: `properties` says what each
 * value is. For a page that shows an object, whether or not the engine has a form to change it.
 */
export interface ObjectFacts {
  kind: string
  properties: readonly PropertySpec[]
  values: Record<string, Cell>
}

/** A value of a written statement: a constant (null: the null value), or left to its declared default. */
export type ObjectStatementArgument = { value: string | null } | { default: true }

/** create (`before` null), alter, or drop (`after` null). */
export interface DdlChange {
  /** The object; for a create, the reference the new object will have. */
  ref: ObjectRef
  before: ObjectProperties | null
  after: ObjectProperties | null
  /** Values of the kind's `createOptions` or `dropOptions`, by name. */
  options?: Readonly<Record<string, Cell>>
}

/**
 * A reference between two record containers as a diagram draws and removes it: a new one from
 * `source` (its `fields`) to `target` (its `targetFields`), or the removal of the one named `name`.
 */
export type RelationChange =
  | {
      action: 'add'
      source: ObjectRef
      fields: readonly string[]
      target: ObjectRef
      targetFields: readonly string[]
      /** The engine's own words for what happens to the referencing records; absent: its default. */
      onDelete?: string
      onUpdate?: string
      /** Absent: the engine names the reference. */
      name?: string
    }
  | { action: 'drop'; source: ObjectRef; name: string }

export interface DdlPort {
  kinds(s: Session): ObjectKindSpec[]
  list(s: Session, parent: ObjectRef, kind: string): Promise<ObjectSummary[]>
  /**
   * The facts of an object for reading (a routine's arguments and result, a type's labels or
   * attributes, a table's storage). A member an engine may not have; an object it has none for is
   * refused.
   */
  facts?(s: Session, ref: ObjectRef): Promise<ObjectFacts>
  /**
   * A statement about the object, written for the user to read and send from the query page:
   * `invoke` (a routine with these values, in the order of its input arguments), `refresh` (a
   * stored query result) or `select` (the records of a record container). Nothing is run. An
   * action the object has none for is refused.
   */
  statement?(
    s: Session,
    ref: ObjectRef,
    action: string,
    values?: readonly ObjectStatementArgument[],
  ): Promise<NativeQuery[]>
  properties(s: Session, ref: ObjectRef): Promise<ObjectProperties>
  /**
   * The parts of the text of a field that has them (`PropertySpec.parts`); null when the engine
   * could not write the same text back from parts, and the field stays text. Nothing is run.
   */
  takeApart?(s: Session, kind: string, property: string, text: string): Promise<DefinitionParts | null>
  /**
   * The text the parts of such a field make. Parts that are not enough for one are refused. `named`
   * is what the form calls a new object the text has to name itself (a routine), where it differs
   * from what the parts say.
   */
  putTogether?(
    s: Session,
    kind: string,
    property: string,
    parts: DefinitionParts,
    named?: { name: string; namespace?: string | undefined },
  ): Promise<string>
  /** The statements that would recreate the object. */
  definition(s: Session, ref: ObjectRef): Promise<NativeQuery[]>
  /** The statements of a change, without running them. */
  script(s: Session, change: DdlChange): Promise<NativeQuery[]>
  /**
   * Runs a change and returns what `script` returns: as one unit where the engine's DDL is
   * transactional and the statements allow it.
   */
  apply(s: Session, change: DdlChange): Promise<NativeQuery[]>
  /** What the object needs, and what goes when it goes. */
  dependencies?(s: Session, ref: ObjectRef): Promise<{ dependsOn: ObjectRef[]; dependents: ObjectRef[] }>
  /**
   * The change of a reference between two record containers, to be given to `script` and `apply`
   * like any other: a diagram connects two fields without knowing how the engine writes a
   * reference. A member an engine without references does not have.
   */
  relationChange?(s: Session, relation: RelationChange): Promise<DdlChange>
  /** The words `RelationChange.onDelete` and `onUpdate` take, the engine's default first. */
  relationRules?(s: Session): readonly string[]
  /**
   * The switches of a copy of the object (capability `structure.duplicate`): what else goes with it
   * (references, privileges, a sequence of its own), whether one that is in the way is dropped. An
   * empty list for a kind the engine copies without switches; refused for one it does not copy.
   */
  copyOptions?(s: Session, ref: ObjectRef): Promise<readonly PropertySpec[]>
  /** The statements of a copy, without running them. */
  copyScript?(s: Session, copy: ObjectCopy): Promise<NativeQuery[]>
  /**
   * Runs a copy and returns what `copyScript` returns; nothing of a copy that fails is left behind
   * where the engine's DDL is transactional. A container is copied on a session of its database.
   * A database is copied on a server-scope session, by the server itself where it can (PostgreSQL's
   * `CREATE DATABASE … TEMPLATE`); a source another connection is using is refused with kind
   * `busy`. Then, and for a database copy of the structure only, the app copies through the dump
   * (`copyByDump`). An engine whose server has no statement that copies a database refuses one as
   * not supported (SQLSTATE 0A000), and the app copies through the dump as well.
   */
  copy?(s: Session, copy: ObjectCopy): Promise<NativeQuery[]>
  /**
   * The values of `nativeDump.exportOptions` that dump `content` and nothing else, for a copy the
   * app makes by dumping the source and loading the dump into the target: a database (into a new
   * database it creates by `apply`), or a container into a namespace of another database. Absent:
   * the engine copies only what `copy` copies.
   */
  copyByDump?(content: ObjectCopy['content']): Readonly<Record<string, Cell>>
  /**
   * True when `copy` itself puts a record container into another database of the server, on the
   * session of the source's database (revision 6): SQL Server names any database of the server
   * (three-part names); SQLite attaches the other file, by the name the server's rules give it. The app then asks the engine, and not the dump, for such a copy; the target
   * may have another name than the source. Absent: a copy into another database goes through
   * `copyByDump`. The engine checks by itself that the session's person may change the target.
   */
  copiesBetweenDatabases?: boolean
  /**
   * The statements that remove every record of a record container and leave the container as it
   * is, without running them (capability `structure.empty`, revision 6). With `empty`: both or
   * neither.
   */
  emptyScript?(s: Session, container: ObjectRef): Promise<NativeQuery[]>
  /**
   * Removes every record of a record container and returns what `emptyScript` returns. The
   * container, its indexes and what else belongs to it stay. A container whose records other
   * records refer to is refused by the engine's own rules, and then nothing is removed.
   */
  empty?(s: Session, container: ObjectRef): Promise<NativeQuery[]>
}

/**
 * A new object like one that exists: a record container under another name or in another namespace
 * of the same database, or a database. `content` says what goes into it: the structure only, the
 * records only (into a container that is already there), or both.
 */
// ── Normalization ─────────────────────────────────────────────────────────────────────────────

/**
 * A step of the normalization wizard on one record container. Both make a new container in the
 * same namespace and take fields out of the source, all or nothing.
 *
 * - `move-group` (1NF): the fields of a repeating group (`phone1`, `phone2`…) become the records of
 *   `target`, one per value that is not null, each with the `key` fields of its source record, under
 *   the name `field`.
 * - `split` (2NF, 3NF): `target` holds each distinct combination of `key` and `dependents`, keyed by
 *   `key`; the dependents leave the source, which keeps `key` to find them again.
 */
export type NormalizationStep =
  | {
      kind: 'move-group'
      container: ObjectRef
      key: string[]
      group: string[]
      target: string
      field: string
    }
  | { kind: 'split'; container: ObjectRef; key: string[]; dependents: string[]; target: string }

/** Fields whose value the `determinant` fields decide, in every record there is. */
export interface FieldDependency {
  determinant: string[]
  dependents: string[]
}

export interface NormalizationPort {
  /** The primary key of a container, in key order; empty when it has none. */
  primaryKey(s: Session, container: ObjectRef): Promise<string[]>
  /**
   * 2NF: the fields outside the primary key that a part of it decides, as the records show; empty
   * for a key of one field and for a container without records.
   */
  partialDependencies(s: Session, container: ObjectRef): Promise<FieldDependency[]>
  /** The statements of a step, without running them. */
  script(s: Session, step: NormalizationStep): Promise<NativeQuery[]>
  /** Runs the step in one transaction; what ran. A step that fails leaves everything as it was. */
  apply(s: Session, step: NormalizationStep): Promise<NativeQuery[]>
}

export interface ObjectCopy {
  source: ObjectRef
  /** The reference the copy has: the same kind as the source, on the same server. */
  target: ObjectRef
  content: 'structure' | 'data' | 'structure_and_data'
  /** Values of `copyOptions`, by name. */
  options?: Readonly<Record<string, Cell>>
}

// ── Definitions ────────────────────────────────────────────────────────────────────────────────

/** Switches of a definition, by the engine's option names (`DefinitionsPort.options`). */
export type DefinitionOptions = Readonly<Record<string, boolean | undefined>>

export interface Definition {
  /** The statements, as one script of the engine's first query language. */
  query: NativeQuery
  /** What could not be written as it is in the source. */
  warnings: string[]
}

/**
 * "Show me the statements" without the rest of the `ddl` port (capability `structure.definitions`):
 * what recreates a record container, a namespace, or anything else the engine can script.
 */
export interface DefinitionsPort {
  /** The switches `definition` takes, as form fields. */
  options(s: Session): PropertySpec[]
  definition(s: Session, ref: ObjectRef, options?: DefinitionOptions): Promise<Definition>
}

// ── Server administration ──────────────────────────────────────────────────────────────────────

/** A result as a table of cells, for pages that show what the server answered. */
export interface ResultTable {
  columns: ColumnMeta[]
  rows: Cell[][]
}

export interface AccountSummary {
  /** How the engine names the account ('app'@'%', a role name). */
  name: string
  canLogin: boolean | null
  /** Engine-specific columns of the accounts list. */
  native: Record<string, unknown>
}

/**
 * A change of accounts, memberships or privileges. `kind` is one of `AccountsPort.changeKinds`;
 * the other members are the engine's, and the engine checks them: a change it cannot read is an
 * `EngineError` of kind 'other', never a statement.
 */
export type AccountChange = { readonly kind: string } & Readonly<Record<string, unknown>>

/** What privileges are read of: `kind` is the engine's ('database', 'table', 'function', …). */
export type PrivilegeTarget = { readonly kind: string } & Readonly<Record<string, unknown>>

/** A class of future objects whose privileges can be preset (PostgreSQL: ALTER DEFAULT PRIVILEGES). */
export interface DefaultPrivilegeClass {
  /** The value a default-privilege change names the class by. */
  key: string
  label: string
  /** The kind of privilege target an object of the class is. */
  targetKind: string
  privileges: string[]
  /** False when the class can only be set for every namespace at once. */
  perNamespace: boolean
}

/**
 * The objects of one namespace that a single change can grant on together, with what each kind
 * of object can be granted (PostgreSQL: a grant on many objects at once).
 */
export interface GrantableObjects {
  kinds: {
    /** The kind of privilege target. */
    kind: string
    label: string
    privileges: string[]
    /** The value that names every object of the kind in the namespace at once; null when there is none. */
    wholeKind: string | null
  }[]
  objects: {
    target: PrivilegeTarget
    /** The name to show: with a routine its argument list. */
    name: string
    /** What the object is, in the engine's words (view, procedure, domain, …). */
    type: string
  }[]
  /** True when there were more objects than one change can name. */
  truncated: boolean
}

export interface PrivilegeReport {
  owner: string | null
  /** False when the object has no grants of its own and `entries` are the engine's defaults. */
  explicit: boolean
  /**
   * The engine refuses a privilege explicitly (SQL Server's DENY, revision 6): a privilege of an
   * entry may be `denied`, and a 'privilege' change takes the action 'deny'. Absent: false.
   */
  deny?: boolean
  /** One entry per grantee and grantor, in the engine's shape. */
  entries: readonly unknown[]
  /** The privileges this kind of object has on this server. */
  available: string[]
}

/**
 * `list` is the whole port for an engine whose account pages are its own. The other members are
 * absent, never functions that throw.
 */
export interface AccountsPort {
  list(s: Session): Promise<AccountSummary[]>
  /** One account with everything the account page shows, in `native`; null when there is none. */
  get?(s: Session, name: string): Promise<AccountSummary | null>
  /** The kinds of change `previewChange` and `applyChange` take. */
  readonly changeKinds?: readonly string[]
  /** The statements of a change, secrets masked; nothing runs. */
  previewChange?(s: Session, change: AccountChange): Promise<NativeQuery[]>
  /** Runs a change as one unit and returns what `previewChange` returns. */
  applyChange?(s: Session, change: AccountChange): Promise<NativeQuery[]>
  /**
   * The connected account's own password (capability `accounts.changeOwnPassword`). `current` is
   * the password the session signed in with, for an engine whose server asks for it (SQL Server,
   * for a login that may not change other logins; revision 6).
   */
  changeOwnPassword?(s: Session, password: string, current?: string): Promise<void>
  /**
   * The kinds of change the account of this connection may ask for at all (a role that may not
   * create roles is not offered `create-role`). Without it: every one of `changeKinds`.
   */
  changeKindsFor?(s: Session): Promise<readonly string[]>
  privileges?(s: Session, target: PrivilegeTarget): Promise<PrivilegeReport>
  /** The privilege target that an object of the tree is; null when it has no privileges of its own. */
  targetOf?(ref: ObjectRef): PrivilegeTarget | null
  /** The classes of object that default privileges are set for, each with what can be granted. */
  defaultPrivilegeClasses?(s: Session): readonly DefaultPrivilegeClass[]
  /** Every explicit grant to an account; null is the engine's "everyone". */
  grantsTo?(s: Session, account: string | null): Promise<ResultTable>
  /** Privileges that objects created later will get, in the engine's shape. */
  defaultPrivileges?(s: Session): Promise<readonly unknown[]>
  /** The objects of a namespace a grant on many objects can name. */
  grantable?(s: Session, namespace: string): Promise<GrantableObjects>
  /**
   * The attributes of an account this engine has, of `ACCOUNT_ATTRIBUTES` (revision 6). Without
   * it: `ROLE_MODEL_ATTRIBUTES`. A create-role or alter-role change naming another is refused.
   */
  readonly attributes?: readonly AccountAttribute[]
  /**
   * Who privileges in the session's namespace can be granted to, when that is not the accounts
   * of `list` (SQL Server: the users and roles of a database; revision 6). Without it: the names
   * `list` returns. Everyone (PUBLIC) is not in it.
   */
  grantees?(s: Session): Promise<string[]>
}

// ── Scheduled jobs ─────────────────────────────────────────────────────────────────────────────

/** A job the server runs on a schedule. */
export interface ScheduledJob {
  id: string
  name: string | null
  /** The schedule as the engine writes it (cron syntax, or an interval). */
  schedule: string
  /** What runs, with any password in it hidden. */
  command: string
  database: string
  user: string
  active: boolean
}

/** One run of a job. */
export interface JobRun {
  job: string
  run: string
  /** The engine's word for how the run went (PostgreSQL: starting, running, succeeded, failed). */
  status: string
  start: string | null
  end: string | null
  /** What the server answered, with any password hidden. */
  message: string | null
  database: string | null
  user: string | null
}

/** A change of scheduled jobs. `kind` is one of `JobsPort.changeKinds`; the engine checks the rest. */
export type JobChange = { readonly kind: string } & Readonly<Record<string, unknown>>

/**
 * When a job of the `steps` model runs (revision 6): a neutral form of a calendar schedule, which
 * the engine writes in its own terms (SQL Server Agent: `freq_type`, `freq_interval`, ...).
 * `every`: once on `date` at `at`; every `interval` days; every `interval` weeks on `weekdays`;
 * every `interval` months on `day`; when the engine's scheduler starts; when the server is idle.
 * `repeat`: within a day from `at`, again every `every` units until `until`.
 */
export interface JobScheduleSpec {
  every: 'once' | 'day' | 'week' | 'month' | 'start' | 'idle'
  interval?: number
  weekdays?: readonly ('sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat')[]
  /** Day of the month, 1 to 31. */
  day?: number
  /** Time of day, HH:MM or HH:MM:SS. */
  at?: string
  /** YYYY-MM-DD: the day of a `once` schedule, else the first day the schedule applies. */
  date?: string
  repeat?: { unit: 'second' | 'minute' | 'hour'; every: number; until?: string }
}

/** A step of a job of the `steps` model. */
export interface JobStep {
  /** 1, 2, ...: the order the steps run in. */
  id: number
  name: string
  /** What runs the command (SQL Server: TSQL, CmdExec, PowerShell, ...). */
  subsystem: string
  database: string | null
  /** The command, with any password hidden. */
  command: string
  /** What follows success and failure, in the engine's words. */
  onSuccess: string
  onFailure: string
  retries: number
}

/** A schedule of a job of the `steps` model. */
export interface JobScheduleInfo {
  id: string
  name: string
  enabled: boolean
  /** The engine's own sentence for it. */
  description: string
  /** Null when the engine has a form the neutral one cannot hold. */
  spec: JobScheduleSpec | null
  /** When it runs next, where the engine knows (ISO text). */
  next: string | null
}

/** One job of the `steps` model with everything a page shows of it. */
export interface JobDetail {
  job: ScheduledJob
  description: string | null
  category: string | null
  steps: JobStep[]
  schedules: JobScheduleInfo[]
  /** How the last run ended, and when. */
  lastRun: { status: string; at: string | null } | null
  /** The job is running now. */
  running: boolean
}

export interface JobsPort {
  /**
   * The engine's kind of job (revision 6). `command` (the default): one schedule and one command
   * per job (pg_cron); changes `schedule`, `alter`, `unschedule`. `steps`: a job is named steps run
   * in order, with any number of schedules (SQL Server Agent); changes `create-job`, `alter-job`,
   * `delete-job`, `start-job`, `add-step`, `alter-step`, `delete-step`, `add-schedule`,
   * `alter-schedule`, `delete-schedule`, of which the engine lists what it takes.
   */
  readonly model?: 'command' | 'steps'
  /** One job with its steps and schedules (`steps` model). */
  detail?(s: Session, id: string): Promise<JobDetail>
  /**
   * What the page says above the list when the server will not run jobs as things are (SQL
   * Server: the Agent is not running), or null.
   */
  notice?(s: Session): Promise<string | null>
  readonly changeKinds: readonly string[]
  list(s: Session): Promise<ScheduledJob[]>
  /** The runs, newest first; of one job with `job`. */
  runs(
    s: Session,
    q: { job: string | null; offset: number; limit: number },
  ): Promise<{ runs: JobRun[]; total: number }>
  /** The statements of a change, with what each costs; nothing runs. */
  previewChange(s: Session, change: JobChange): Promise<NativeQuery[]>
  applyChange(s: Session, change: JobChange): Promise<NativeQuery[]>
}

export interface ActivityPort {
  /** The running sessions as a table; `idColumn` is the column `cancel` and `terminate` take. */
  sessions(s: Session): Promise<{ columns: ColumnMeta[]; rows: Cell[][]; idColumn: number }>
  cancel?(s: Session, id: string): Promise<void>
  terminate?(s: Session, id: string): Promise<void>
  /** The locks held and awaited. */
  locks?(s: Session): Promise<ResultTable>
}

export interface SettingRow {
  name: string
  value: string | null
  /** A second value when the engine has two levels (session and global). */
  sessionValue?: string | null
  editable: boolean
  description?: string
  docUrl?: string
}

/**
 * Where a value of a setting is written: the server's configuration (the default), this session
 * only, or stored for a database and/or an account (null: every one).
 */
export type SettingScope =
  | { level: 'system' }
  | { level: 'session' }
  | { level: 'stored'; database: string | null; account: string | null }

export interface StoredSetting {
  /** Null: for every database. */
  database: string | null
  /** Null: for every account. */
  account: string | null
  name: string
  value: string
}

export interface SettingsPort {
  /**
   * Where the settings live (revision 6): of the server, read and written on a connection to it
   * (the default), or of each database, on a connection to that database (a SQLite file's PRAGMAs).
   */
  readonly level?: 'server' | 'database'
  list(s: Session): Promise<SettingRow[]>
  /** The scopes `set` and `reset` take on this server, the default first. */
  readonly scopes?: readonly SettingScope['level'][]
  /** Without `scope`: the engine's default (MySQL: global; PostgreSQL: the configuration). */
  set?(s: Session, name: string, value: string, scope?: SettingScope): Promise<void>
  /** Back to the value the scope would have without this change. */
  reset?(s: Session, name: string, scope?: SettingScope): Promise<void>
  /** The statements `set` (a value) or `reset` (null) would run. */
  preview?(s: Session, name: string, value: string | null, scope?: SettingScope): Promise<NativeQuery[]>
  /** Makes the server read its configuration again. */
  reload?(s: Session): Promise<void>
  /** The values stored per database and per account. */
  stored?(s: Session): Promise<StoredSetting[]>
}

export interface StatusSnapshot {
  /** Counters and gauges by name, as the server's text. */
  values: Record<string, string>
  /** When the server started, ISO 8601, when it says. */
  startedAt: string | null
}
export interface StatusPort {
  snapshot(s: Session): Promise<StatusSnapshot>
  /** One row per database. */
  databases?(s: Session): Promise<ResultTable>
  /**
   * The statements that cost most (capability `status.statements`); null when the server does not
   * collect them. `orderBy` is one of `statementOrders`.
   */
  statements?(s: Session, opts?: { orderBy?: string; limit?: number }): Promise<ResultTable | null>
  readonly statementOrders?: readonly string[]
  /**
   * The charts of the monitor: lines drawn from the values of successive snapshots. Each series
   * names a key of `StatusSnapshot.values`; a key the snapshot lacks draws nothing.
   */
  charts?(s: Session): readonly StatusChart[]
  /**
   * The advisor (capability `status.advisor`): the rules that hold for the server as it is, from
   * its statistics and settings, the most severe first. A rule that does not hold is not listed.
   */
  advise?(s: Session): Promise<AdvisorFinding[]>
}

export interface StatusSeries {
  /** A key of `StatusSnapshot.values`. */
  key: string
  label: string
  /**
   * `value`: the value as read. `rate`: its change per second between two snapshots (a counter).
   * `ratio`: the change of `key` as a percentage of the change of `key` and `of` together (hits
   * of hits and reads).
   */
  kind: 'value' | 'rate' | 'ratio'
  of?: string
}

export interface StatusChart {
  id: string
  label: string
  /** How the values are printed: a count, a percentage, bytes, seconds. */
  unit: 'count' | 'percent' | 'bytes' | 'seconds'
  series: readonly StatusSeries[]
}

export interface AdvisorFinding {
  /** The rule, stable between versions: what documentation and tests name it by. */
  id: string
  label: string
  severity: 'info' | 'warning' | 'critical'
  /** What was measured, as the person reads it. */
  value: string
  /** Why the rule holds. */
  justification: string
  /** What to do about it. */
  recommendation: string
  /** The settings the recommendation is about. */
  settings?: readonly string[]
}

export interface MaintenanceOperation {
  id: string
  label: string
  /** The switches of the operation, as form fields. */
  options?: readonly PropertySpec[]
}

export interface MaintenancePort {
  operations(s: Session, ref: ObjectRef): Promise<MaintenanceOperation[]>
  /** `options` are values of the operation's `options`, by name; an unknown name or value is refused. */
  run(
    s: Session,
    ref: ObjectRef,
    id: string,
    options?: Readonly<Record<string, Cell>>,
  ): AsyncIterable<ResultItem>
  /** The statement `run` would send. */
  statement?(s: Session, ref: ObjectRef, id: string, options?: Readonly<Record<string, Cell>>): NativeQuery
  /** Sizes, estimates and the last maintenance of the containers below a namespace. */
  overview?(s: Session, scope: ObjectRef): Promise<ResultTable>
}

/** A node of a query plan, as the tree view draws it. */
export interface PlanNode {
  /** The operation: 'Seq Scan', 'Hash Join', 'table scan', … */
  type: string
  relation: string | null
  alias: string | null
  index: string | null
  /** The planner's cost, in the engine's unit. */
  cost: { startup: number; total: number } | null
  /** The planner's row estimate. */
  rows: number | null
  /** When the statement ran: per loop. */
  actual: { startupMs: number | null; totalMs: number | null; rows: number; loops: number } | null
  /** Time in the node itself, without its children; null when the engine does not time nodes. */
  exclusiveMs: number | null
  /** Conditions and filters, by the engine's label. */
  conditions: Record<string, string>
  /** Everything else the engine printed for the node. */
  details: Record<string, unknown>
  children: PlanNode[]
}

export interface PlanTree {
  root: PlanNode
  planningMs: number | null
  executionMs: number | null
  /** The statement that was sent. */
  statement: string
  /** What the engine printed beside the plan. */
  details: Record<string, unknown>
  /** The engine's own output as it was. */
  raw: unknown
}

export type ExplainResult =
  | { format: 'tree'; plan: PlanTree }
  | { format: 'table'; plan: ResultTable }
  /** An engine-specific document no generic view reads. */
  | { format: 'json'; plan: unknown }

export interface ExplainRequest {
  /**
   * Run the statement and report what happened (capability `query.explain.analyze`). An engine runs
   * a statement that changes data so that nothing stays. An engine or a connection without the
   * capability refuses the request: a plan asked to be measured is never answered unmeasured.
   */
  analyze: boolean
  /** Values of the port's `options`, by name. */
  options?: Readonly<Record<string, Cell>>
}

export interface ExplainPort {
  /** The switches of a plan on this server, as form fields. */
  options?(s: Session): PropertySpec[]
  explain(s: Session, q: NativeQuery, opts: ExplainRequest): Promise<ExplainResult>
  /** The statement `explain` would send. */
  statement?(s: Session, q: NativeQuery, opts: ExplainRequest): NativeQuery
}

/** What a read-only replication page shows: facts by name, and the engine's own tables. */
export interface ReplicationReport {
  state: Record<string, Cell>
  sections: { id: string; label: string; table: ResultTable }[]
}

/**
 * The part of a replication port a generic, read-only page reads. `FeaturePorts.replication` stays
 * the engine's own type: a port with this member has the generic page.
 */
export interface ReplicationReader {
  report(s: Session): Promise<ReplicationReport>
}

/**
 * Actions on what the replication report lists, for an engine whose port has them: the kinds of
 * object that can be changed, what can be done to each, and the statements of one action.
 */
export interface ReplicationAction {
  /** 'create', 'alter', 'drop', 'enable', … */
  id: string
  label: string
  /** The form of the action. */
  properties: readonly PropertySpec[]
  /** The action removes something or cannot be taken back. */
  destructive?: boolean
}
export interface ReplicationActionKind {
  /** 'publication', 'subscription', 'slot', … */
  kind: string
  label: string
  actions: readonly ReplicationAction[]
}
export interface ReplicationActionRequest {
  kind: string
  action: string
  /** The object the action is about; absent for 'create'. */
  name?: string
  values: Readonly<Record<string, Cell>>
}
export interface ReplicationActions {
  actionKinds(s: Session): ReplicationActionKind[]
  /** The statements of the action, with secrets masked. Runs nothing. */
  previewAction(s: Session, req: ReplicationActionRequest): Promise<NativeQuery[]>
  /** Runs the action and returns what ran, with secrets masked. */
  applyAction(s: Session, req: ReplicationActionRequest): Promise<NativeQuery[]>
}

// ── Comparing two namespaces ───────────────────────────────────────────────────────────────────

/** One side of a comparison: a session in the namespace, and the namespace (a database or a schema). */
export interface CompareSide {
  session: Session
  scope: ObjectRef
}
/** One statement of the plan that makes the target look like the source. */
export interface CompareStatement {
  query: NativeQuery
  /** What running it costs, in the engine's own classes ('metadata', 'rewrite', 'destructive', …). */
  safety: readonly string[]
  note: string
  /** The object it is about, as a person reads it. */
  object: string
}
export interface CompareDifference {
  object: string
  change: 'create' | 'alter' | 'drop'
}
export interface CompareResult {
  differences: CompareDifference[]
  /** In the order they run, on the target. */
  statements: CompareStatement[]
  warnings: string[]
  /** Differences the engine has no statement for. */
  refused: string[]
}
export interface ComparePort {
  /** The switches of a comparison (owners, comments, privileges), as form fields. */
  compareOptions(s: Session): PropertySpec[]
  /**
   * What has to run on `target` for it to hold what `source` holds. The two sessions may be of two
   * servers of the same engine. Changes nothing on either side.
   */
  compare(
    source: CompareSide,
    target: CompareSide,
    options?: Readonly<Record<string, Cell>>,
  ): Promise<CompareResult>
}

// ── Spatial values ─────────────────────────────────────────────────────────────────────────────

export interface SpatialPort {
  /**
   * Values of `geometry` columns, as cells carry them, in the form a map viewer reads. `namespace`
   * says where the values came from (the database whose spatial types they are of).
   */
  display(s: Session, namespace: ObjectRef, values: readonly (string | null)[]): Promise<SpatialDisplayItem[]>
}

// ── The engine's own dump format ───────────────────────────────────────────────────────────────

export interface DumpRequest {
  /** What to dump: databases, schemas or containers. Empty: the namespace of the session. */
  objects: readonly ObjectRef[]
  /** Values of `exportOptions`, by name. */
  options: Record<string, Cell>
  signal?: AbortSignal
}
/** Receives the dump in pieces; a write resolves when the piece is accepted (back-pressure). */
export interface OutputHandler {
  write(chunk: string | Uint8Array): Promise<void>
}
export interface ImportOptions {
  /** Where unqualified names in the dump resolve. */
  scope: ObjectRef
  charset?: string
  /** Stop at the first failing statement (default) or go on. */
  onError?: 'stop' | 'continue'
  options?: Record<string, Cell>
  signal?: AbortSignal
  /** Called as the import advances: input read, statements run, records stored, statements failed. */
  onProgress?: (progress: ImportProgress) => void
}

export interface ImportProgress {
  bytes: number
  statements: number
  records: number
  errors: number
}

/** Records out of a container or a query, or into a container, in a format of the engine's bulk path. */
export interface BulkFormat {
  /** 'csv', 'text', … */
  id: string
  label: string
  /** The switches of the format (delimiter, header, null text), as form fields. */
  options: readonly PropertySpec[]
  /** Records only go out in it (GeoJSON): an import does not take it. */
  exportOnly?: boolean
  /** A capability the connection must have for the format (GeoJSON: `types.spatial`); without it the server leaves the format out. */
  needs?: CapabilityKey
  /** The file name extension and media type of an export; absent: from the id ('csv', 'txt'). */
  extension?: string
  mimeType?: string
}
export interface BulkExportRequest {
  source: { container: ObjectRef; fields?: readonly string[] } | { query: NativeQuery }
  format: string
  options?: Readonly<Record<string, Cell>>
  signal?: AbortSignal
}
export interface BulkImportRequest {
  container: ObjectRef
  /**
   * The fields the input's columns go to, in order; absent: the container's fields in their order.
   * null: the input's column at that place is read and left out.
   */
  fields?: readonly (string | null)[]
  /**
   * A record whose key (or any unique constraint) is already there: 'error' (the default) ends the
   * import with nothing stored, 'skip' leaves the stored record and goes on.
   */
  onConflict?: 'error' | 'skip'
  format: string
  options?: Readonly<Record<string, Cell>>
  signal?: AbortSignal
}

/** What a bulk import stored, where the engine counts what it left out too. */
export interface BulkImportResult {
  records: number
  /** Records of the input that were not stored because of `onConflict: 'skip'`. */
  skipped: number
}

/**
 * The dump of the engine and its bulk path. The bulk members are members an engine may not have
 * (capabilities `export.bulk`, `import.bulk`).
 */
/** The script of what belongs to the server as a whole (capability `export.globals`). */
export interface GlobalsExport {
  script: string
  /** What the script leaves out and why. */
  warnings: string[]
}
export interface NativeDumpPort {
  /** The switches of the export of what belongs to the server as a whole. */
  globalsOptions?(s: Session): PropertySpec[]
  /** Accounts and storage locations as one script. Changes nothing. */
  exportGlobals?(s: Session, options?: Readonly<Record<string, Cell>>): Promise<GlobalsExport>
  exportOptions(s: Session): PropertySpec[]
  /** Needs a session of its own (`Connector.openDedicated`): the dump holds a transaction for its whole length. */
  export(s: Session, req: DumpRequest, out: OutputHandler): Promise<void>
  importOptions?(s: Session): PropertySpec[]
  /** Yields a `done` or `error` item per statement that ran, and notices; needs a session of its own. */
  import(s: Session, input: AsyncIterable<Uint8Array>, opts: ImportOptions): AsyncIterable<ResultItem>
  bulkFormats?(s: Session): BulkFormat[]
  bulkExport?(s: Session, req: BulkExportRequest, out: OutputHandler): Promise<void>
  /** The number of records stored. */
  bulkImport?(
    s: Session,
    input: AsyncIterable<Uint8Array>,
    req: BulkImportRequest,
  ): Promise<number | BulkImportResult>
  /**
   * The database of the session as the engine's own file (capability `export.file`): one
   * consistent state of it, written to `out` as it is read. Needs a session of its own. Only for a
   * file the session may open; nothing is left behind on the server.
   */
  exportFile?(s: Session, out: OutputHandler, signal?: AbortSignal): Promise<void>
  /** The file name extension and media type of what `exportFile` writes. */
  readonly fileType?: { extension: string; mimeType: string }
}
