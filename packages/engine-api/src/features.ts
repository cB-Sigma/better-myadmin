import type { Cell } from './cell.ts'
import type { Filter } from './filter.ts'
import type { ContainerDescription, PropertySpec } from './model.ts'
import type { Session } from './ports.ts'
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
  text: string
  /** Character offset of the statement in the script. */
  start: number
  end: number
}

export interface StatementInfo {
  /** The statement's leading keyword(s), upper case: 'SELECT', 'CREATE TABLE', 'VACUUM'. */
  type: string
  returnsRows: boolean
  /** A row limit can be added by `paginate`. */
  pageable: boolean
  /** Changes data, structure, the session's state, or nothing. */
  effect: 'read' | 'data' | 'structure' | 'session' | 'other'
  /** Must not run inside a transaction block or together with other statements. */
  standalone: boolean
  /** The namespace the statement switches the session to, when it does (`USE db`). */
  switchesTo: ObjectRef | null
}

export interface LintMessage {
  severity: 'error' | 'warning'
  message: string
  /** Character offsets in the text. */
  from: number
  to: number
}

export interface SqlLanguagePort {
  quoteIdentifier(name: string): string
  quoteLiteral(value: string, s: Session): string
  /** The qualified, quoted name of an object. */
  qualify(ref: ObjectRef): string
  split(text: string, s: Session): SplitStatement[]
  classify(statement: string, s: Session): StatementInfo
  /** The statement with a row limit, or null when one cannot be added. */
  paginate(statement: string, page: { offset: number; limit: number }, s: Session): string | null
  /** The single container a result's rows come from, with its key present: the result is editable. */
  editableSource(statement: string, columns: ColumnMeta[], s: Session): ObjectRef | null
  format(text: string): string
  lint(text: string, s: Session): LintMessage[]
  /** A filter tree as a condition of this language. */
  compileFilter(filter: Filter, container: ContainerDescription): string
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
