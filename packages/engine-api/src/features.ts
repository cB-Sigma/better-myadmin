import type { Cell } from './cell.ts'
import type { Filter } from './filter.ts'
import type { ContainerDescription, PropertySpec } from './model.ts'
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
  sqlLanguage: SqlLanguagePort
  ddl: DdlPort
  accounts: AccountsPort
  activity: ActivityPort
  settings: SettingsPort
  status: StatusPort
  maintenance: MaintenancePort
  explain: ExplainPort
  nativeDump: NativeDumpPort
  /** MySQL only today: typed by the engine package. */
  replication: unknown
}
export type FeatureKey = keyof FeaturePorts
export const FEATURE_KEYS: readonly FeatureKey[] = [
  'sqlLanguage',
  'ddl',
  'accounts',
  'activity',
  'settings',
  'status',
  'maintenance',
  'explain',
  'nativeDump',
  'replication',
]

// ── SQL as a query language ────────────────────────────────────────────────────────────────────

export interface SplitStatement {
  /** The statement without its delimiter. */
  text: string
  /** Offsets of `text` in the script, in UTF-16 code units: `script.slice(start, end) === text`. */
  start: number
  end: number
}

export interface StatementInfo {
  /**
   * The command, in upper case and one word: the statement's first keyword ('SELECT', 'INSERT',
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
  /** The namespace the statement switches the session to, when it does (`USE db`). */
  switchesTo: ObjectRef | null
  /** The object tree may have changed: the navigation reloads after the statement. */
  reloads: boolean
  /** The one container the statement reads or changes, when it names exactly one and the engine can tell. */
  target: ObjectRef | null
  /** What the engine's parser knows beyond this, for the engine's own pages. */
  native?: Record<string, unknown>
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
export interface SqlLanguagePort {
  /**
   * Any name as one quoted identifier. '*' is the identifier named `*`, not the list of all columns.
   * An empty name is no identifier: it throws a RangeError, as does a name the engine cannot store.
   */
  quoteIdentifier(name: string): string
  quoteLiteral(value: string, s: Session): string
  /** The qualified, quoted name of an object. */
  qualify(ref: ObjectRef): string
  /** The statements of a script in order, empty ones left out. */
  split(text: string, s: Session, opts?: SplitOptions): SplitStatement[]
  classify(statement: string, s: Session): StatementInfo
  /**
   * The statement with a row limit, an offset or another order; null when the statement cannot be
   * rewritten that way (it is not a query, it has a clause the rewrite would change the meaning of,
   * or the engine has no rewrite for one of the options). With no option set, the statement itself.
   */
  rewrite(statement: string, opts: RewriteOptions, s: Session): string | null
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
  format?(text: string, s: Session, opts?: FormatOptions): string
  lint?(text: string, s: Session, opts?: LintOptions): LintMessage[]
  /**
   * A filter tree as a condition of this language, complete as text: values are written as literals
   * with the session's quoting rules. Asynchronous, because what an operator means for a field is in
   * the connection's type catalogue.
   */
  compileFilter(filter: Filter, container: ContainerDescription, s: Session): Promise<string>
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

export interface DdlPort {
  kinds(s: Session): ObjectKindSpec[]
  list(s: Session, parent: ObjectRef, kind: string): Promise<ObjectSummary[]>
  properties(s: Session, ref: ObjectRef): Promise<ObjectProperties>
  /** The statements that would recreate the object. */
  definition(s: Session, ref: ObjectRef): Promise<NativeQuery[]>
  /** create (before null), alter, or drop (after null): the script, without running it. */
  script(
    s: Session,
    change: { ref: ObjectRef; before: ObjectProperties | null; after: ObjectProperties | null },
  ): Promise<NativeQuery[]>
  dependencies?(s: Session, ref: ObjectRef): Promise<{ dependsOn: ObjectRef[]; dependents: ObjectRef[] }>
}

// ── Server administration ──────────────────────────────────────────────────────────────────────

export interface AccountSummary {
  /** How the engine names the account ('app'@'%', a role name). */
  name: string
  canLogin: boolean | null
  /** Engine-specific columns of the accounts list. */
  native: Record<string, unknown>
}

export interface AccountsPort {
  list(s: Session): Promise<AccountSummary[]>
  /** Creates logins for sign-on. Null when the engine cannot create logins over a connection. */
  readonly provision: LoginProvisioner | null
}

export interface ActivityPort {
  /** The running sessions as a table; `idColumn` is the column `cancel` and `terminate` take. */
  sessions(s: Session): Promise<{ columns: ColumnMeta[]; rows: Cell[][]; idColumn: number }>
  cancel?(s: Session, id: string): Promise<void>
  terminate?(s: Session, id: string): Promise<void>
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
export interface SettingsPort {
  list(s: Session): Promise<SettingRow[]>
  set?(s: Session, name: string, value: string): Promise<void>
}

export interface StatusSnapshot {
  /** Counters and gauges by name, as the server's text. */
  values: Record<string, string>
  /** When the server started, ISO 8601, when it says. */
  startedAt: string | null
}
export interface StatusPort {
  snapshot(s: Session): Promise<StatusSnapshot>
}

export interface MaintenancePort {
  operations(s: Session, ref: ObjectRef): Promise<{ id: string; label: string }[]>
  run(s: Session, ref: ObjectRef, id: string): AsyncIterable<ResultItem>
}

export interface ExplainPort {
  explain(
    s: Session,
    q: NativeQuery,
    opts: { analyze: boolean },
  ): Promise<{ format: 'table' | 'json'; plan: unknown }>
}

// ── The engine's own dump format ───────────────────────────────────────────────────────────────

export interface DumpRequest {
  /** What to dump: databases, schemas or containers. */
  objects: readonly ObjectRef[]
  /** Values of `exportOptions`, by name. */
  options: Record<string, Cell>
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
}

export interface NativeDumpPort {
  exportOptions(s: Session): PropertySpec[]
  export(s: Session, req: DumpRequest, out: OutputHandler): Promise<void>
  import(s: Session, input: AsyncIterable<Uint8Array>, opts: ImportOptions): AsyncIterable<ResultItem>
}
