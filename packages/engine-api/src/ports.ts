import type { CapabilitySet } from './capabilities.ts'
import type { ChangeSet, RecordId } from './change.ts'
import type { EngineError, EngineId } from './errors.ts'
import type {
  ApplyOptions,
  ApplyResult,
  BrowsePage,
  BrowseRequest,
  ChildrenRequest,
  CompletionSchema,
  ContainerDescription,
  Count,
  CountMode,
  InsertForm,
  RecordData,
  TreeNode,
  TypeGroup,
  TypeInfo,
} from './model.ts'
import type { NativeQuery, ResultItem } from './query.ts'
import type { ObjectRef, RefSegment } from './ref.ts'

/**
 * A configured server as an engine sees it: its index, its engine and the `Servers[i]` settings,
 * which the engine reads by name (the shared keys and its own `connectionSettings`).
 */
export type ServerConfig = {
  readonly index: number
  readonly engine: EngineId
  readonly [setting: string]: unknown
}

export interface Credentials {
  user: string
  password: string
}

/** Where a session works: what a selected database (and schema) is. */
export type Scope =
  /** Server-wide pages. */
  | { level: 'server' }
  /** A database, or a database and schema. */
  | { level: 'namespace'; path: readonly RefSegment[] }

/** Receives every statement a session runs, for the console's history and the debug log. */
export interface StatementLog {
  record(entry: {
    query: NativeQuery
    label?: string
    ms: number
    rows: number | null
    error?: EngineError
  }): void
}

export interface OpenRequest {
  /** Identifies the login the pools belong to: session id and server index. */
  loginKey: string
  server: ServerConfig
  creds: Credentials
  scope: Scope
  locale?: string
  log: StatementLog
}

export interface ServerIdentity {
  /** 'mysql' | 'mariadb' | 'percona' | 'postgresql' … A flavour of the engine, not an engine id. */
  flavor: string
  /** As the server prints it. */
  version: string
  /** Major, minor and patch as one number: 80402, 190000. */
  versionInt: number
  comment: string
}

/** What `cancel` needs to find a running statement; plain data the engine defines. */
export type SessionTarget = Readonly<Record<string, string | number>>

export interface ExecuteOptions {
  /** A stable label for the statement in logs. */
  label?: string
  /**
   * Stream rows instead of buffering them (exports). One statement only: with text that holds more
   * than one, the session yields a single `error` item and runs nothing.
   */
  unbuffered?: boolean
  maxRows?: number
  signal?: AbortSignal
}

/**
 * Whether the session is inside a transaction block: 'open', 'failed' (open, and every statement
 * fails until it is rolled back) or 'idle'.
 */
export type TransactionStatus = 'idle' | 'open' | 'failed'

export interface Session {
  /** The configured server this session is connected to; `server.index` is what an `ObjectRef` carries. */
  readonly server: ServerConfig
  readonly identity: ServerIdentity
  readonly scope: Scope
  readonly target: SessionTarget
  /**
   * Engine-private facts of the connection that the engine's own ports read (MySQL: `sqlMode`,
   * `charset`, `collation`; PostgreSQL: `standardConformingStrings`). Generic code passes the
   * session on and does not read them.
   */
  readonly settings: Readonly<Record<string, string>>
  /** As of the last statement; null when the engine does not know (capability `query.transactionStatus`). */
  readonly transaction: TransactionStatus | null
  /**
   * Runs the text and yields what comes back, in order.
   *
   * Text with several statements (capability `query.multi`) yields one `columns`/`rows`…/`done`
   * group, or one `done`, per statement that ran. The first statement that fails ends the run with
   * an `error` item; whether the statements before it took effect, and whether their results are
   * yielded, is the engine's (MySQL: they took effect and are yielded; PostgreSQL: the text is one
   * implicit transaction, nothing took effect and only the error is yielded). A caller that needs
   * per-statement results and errors splits the text with the `sqlLanguage` port and executes the
   * statements one by one.
   *
   * A failure of the statement is an `error` item, never a rejection; a rejection is a fault of the
   * call (a query language the engine does not have, parameters where it takes none).
   */
  execute(query: NativeQuery, opts?: ExecuteOptions): AsyncIterable<ResultItem>
  release(): void
  /** Closes the connection instead of returning it to the pool. */
  destroy(): void
}

export interface Connector {
  /** A throw-away connection: checks the credentials, reads flavour and version, applies the minimum version. */
  probe(server: ServerConfig, creds: Credentials): Promise<ServerIdentity>
  /** A pooled session in a scope. The engine owns the pool key and the post-connect set-up. */
  open(req: OpenRequest): Promise<Session>
  /** A session that is not shared with other requests of the login (console tab, import, export). */
  openDedicated(req: OpenRequest): Promise<Session>
  /** Stops the statement a session is running, from another connection. */
  cancel(req: OpenRequest, target: SessionTarget): Promise<void>
  dropLogin(loginKey: string): Promise<void>
  closeAll(): Promise<void>
  /** The neutral form of something a driver threw; null when it is not a database error. */
  normaliseError(e: unknown): EngineError | null
}

export interface Catalog {
  /** The children of a node; `parent` null is the server itself. */
  children(s: Session, parent: ObjectRef | null, req: ChildrenRequest): Promise<TreeNode[]>
  exists(s: Session, ref: ObjectRef): Promise<boolean>
  /** Fields, keys, indexes and relations of a record container. */
  describe(s: Session, ref: ObjectRef): Promise<ContainerDescription>
  /** Names for the object search. */
  search(
    s: Session,
    scope: ObjectRef,
    req: { text: string; kinds?: string[]; limit: number },
  ): Promise<TreeNode[]>
  completion(s: Session, scope: ObjectRef): Promise<CompletionSchema>
}

export interface DataPort {
  browse(s: Session, req: BrowseRequest): Promise<BrowsePage>
  /**
   * `mode` 'exact' counts; 'estimate' answers from statistics without reading the records; 'auto'
   * (the default) is the engine's choice, told by `Count.quality`. A mode the connection does not
   * have (`count.exact`, `count.estimate`) falls back to the other.
   */
  count(s: Session, req: Pick<BrowseRequest, 'container' | 'filter'> & { mode?: CountMode }): Promise<Count>
  /** One record by identity, whole (the edit form, a truncated grid cell). */
  get(s: Session, container: ObjectRef, id: RecordId): Promise<RecordData | null>
  /** The native statements a change set would run, for the preview. */
  preview(s: Session, change: ChangeSet): Promise<NativeQuery[]>
  apply(s: Session, change: ChangeSet, opts?: ApplyOptions): Promise<ApplyResult>
  /** What the insert form shows before anything is entered: one entry per field the container declares. */
  insertForm(s: Session, container: ObjectRef): Promise<InsertForm>
}

export interface TypeCatalog {
  /** The types the field form offers, grouped, for this connection. */
  list(s: Session, scope: ObjectRef): Promise<TypeGroup[]>
  /**
   * Never fails: an unknown type is `opaque` and edits as text. Asynchronous and on a session,
   * because the types of a connection (enums and their values, domains, extension types) are in its
   * catalogue; `scope` is where a name without a namespace is looked up.
   */
  describe(s: Session, scope: ObjectRef, nativeType: string): Promise<TypeInfo>
}

/** The capabilities of a connection: flavour, version and the user's privileges decide. */
export type CapabilityProbe = (session: Session) => Promise<CapabilitySet>
