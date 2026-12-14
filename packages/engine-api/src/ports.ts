import type { CapabilitySet } from './capabilities.ts'
import type { Cell } from './cell.ts'
import type { ChangeSet, RecordId } from './change.ts'
import type { EngineError, EngineId } from './errors.ts'
import type { FieldPath } from './filter.ts'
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
  ScopeSummary,
  SearchRequest,
  TreeNode,
  TypeGroup,
  TypeInfo,
} from './model.ts'
import type { ColumnMeta, NativeQuery, ResultItem } from './query.ts'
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
    /**
     * The text holds a secret (a password, a password verifier): `query.text` is what may be shown
     * and stored, with the secret masked by the engine, not what was sent.
     */
    redacted?: boolean
  }): void
}

/**
 * The person a login stands for, as the application knows them: the name they signed in with, and
 * the e-mail address and groups their sign-on vouched for. For an engine without accounts
 * (`authentication: 'none'`), which decides itself what the person may open and change.
 */
export interface Person {
  /** The login's user name: the sign-on login, the account typed at the login form, the configured user. */
  user: string
  email?: string
  /** The sign-on groups or roles; none for a login that did not come through sign-on. */
  groups: readonly string[]
}

export interface OpenRequest {
  /** Identifies the login the pools belong to: session id and server index. */
  loginKey: string
  server: ServerConfig
  creds: Credentials
  /**
   * Who the login is, for an engine whose descriptor says `authentication: 'none'`; absent for the
   * others. Such an engine opens nothing for a request without it.
   */
  person?: Person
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

/** The account a session runs as. */
export interface SessionAccount {
  /** As the server names it; it can differ from the login (a role that was set, a pooler). */
  user: string
  /** An administrator of the server (`AllowRoot = false` refuses it): MySQL's root, a PostgreSQL superuser. */
  privileged: boolean
}

/** What `cancel` needs to find a running statement; plain data the engine defines. */
export type SessionTarget = Readonly<Record<string, string | number>>

export interface ExecuteOptions {
  /** A stable label for the statement in logs. */
  label?: string
  /**
   * Stream rows instead of buffering them (exports). One unit with one result only: with text that
   * holds more than one statement (for an engine that runs batches: more than one batch, or a batch
   * the engine can see holds several statements), the session yields a single `error` item and
   * runs nothing.
   */
  unbuffered?: boolean
  maxRows?: number
  signal?: AbortSignal
  /**
   * What the statement log records in place of the text, when the text holds a secret; the entry is
   * marked `redacted`.
   */
  logAs?: string
  /**
   * Inside an open transaction: a statement the engine refuses before it runs (an error of kind
   * 'syntax') leaves the transaction as it was, where the engine can undo one statement (a
   * savepoint), so the caller can send another form of it. Any other failure leaves the transaction
   * as the statement left it. Outside a transaction, and for an engine without the means, it
   * changes nothing.
   */
  contained?: boolean
  /**
   * The statement may read and must not change anything (capability `query.readOnly`). The engine
   * runs it so that the server refuses a change, in whatever way its server has (a read-only
   * transaction, a connection that only reads), and leaves nothing of it behind: no open
   * transaction, and no setting the statement made. A change that was refused is an `error` item of
   * kind 'permission'.
   *
   * The text is one statement. The session yields a single `error` item and runs nothing when the
   * text holds more than one, when the session is inside a transaction, with `unbuffered`, and on
   * an engine or a connection without the capability: a statement asked to be read-only is never
   * run in any other way.
   */
  readOnly?: boolean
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
  /**
   * What `Connector.cancel` takes to stop a statement of this session, pooled or dedicated: the
   * application remembers it for a run and needs nothing else.
   */
  readonly target: SessionTarget
  /**
   * Engine-private facts of the connection that the engine's own ports read (MySQL: `sqlMode`,
   * `charset`, `collation`; PostgreSQL: `standardConformingStrings`). Generic code passes the
   * session on and does not read them.
   */
  readonly settings: Readonly<Record<string, string>>
  /**
   * As of the last statement; null when the engine does not know (capability
   * `query.transactionStatus`). Valid once the iteration of `execute` has ended, also when it ended
   * with an `error` item: an engine whose driver reports the error before the server has settled
   * waits for the server.
   */
  readonly transaction: TransactionStatus | null
  /**
   * The connection is gone (the server ended it, the network dropped): nothing more runs on this
   * session, and a transaction it had open is lost. A member an engine may not have.
   */
  readonly lost?: boolean
  /**
   * The account the session runs as and whether it is an administrator. A member an engine may not
   * have: absent, the login name is the account and only the descriptor's `rootAccounts` are
   * administrators.
   */
  account?(): Promise<SessionAccount>
  /**
   * Runs the text and yields what comes back, in order.
   *
   * The text is one unit of execution (`SplitStatement`): a statement, or a batch for an engine that
   * runs batches. Text with several statements (capability `query.multi`) yields one
   * `columns`/`rows`…/`done` group, or one `done`, per statement that ran. The first statement that fails ends the run with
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
  /**
   * Stops the statement a session is running, while its `execute` is still being read. How is the
   * engine's: from another connection (MySQL's KILL QUERY, PostgreSQL's pg_cancel_backend), or on
   * the session's own connection where the protocol has a cancel message (TDS's attention), in
   * which case the target names a connection of this process. The statement ends with an error of
   * kind 'cancelled'; a target that runs nothing is not an error.
   */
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
  /**
   * The record container of this name in a namespace, whatever its kind; null when there is none.
   * Without it a caller asks `exists` for each container kind of the descriptor.
   */
  resolveContainer?(s: Session, namespace: ObjectRef, name: string): Promise<ObjectRef | null>
  /** Fields, keys, indexes and relations of a record container. */
  describe(s: Session, ref: ObjectRef): Promise<ContainerDescription>
  /** Names for the object search. */
  search(s: Session, scope: ObjectRef, req: SearchRequest): Promise<TreeNode[]>
  /**
   * A database, a namespace or a container as a page scope. A member an engine may not have: then
   * a caller builds the scope from `exists` and `describe`.
   */
  summary?(s: Session, ref: ObjectRef): Promise<ScopeSummary>
  completion(s: Session, scope: ObjectRef): Promise<CompletionSchema>
}

export interface DataPort {
  browse(s: Session, req: BrowseRequest): Promise<BrowsePage>
  /**
   * `mode` 'exact' counts; 'estimate' answers from statistics without reading the records; 'auto'
   * (the default) is the engine's choice, told by `Count.quality`. A mode the connection does not
   * have (`count.exact`, `count.estimate`) falls back to the other.
   */
  count(
    s: Session,
    req: Pick<BrowseRequest, 'container' | 'filter'> & {
      mode?: CountMode
      /** For `auto`: count exactly up to this many expected records. The engine's own limit when absent. */
      exactLimit?: number
    },
  ): Promise<Count>
  /** One record by identity, whole (the edit form, a truncated grid cell). */
  get(s: Session, container: ObjectRef, id: RecordId): Promise<RecordData | null>
  /** The native statements a change set would run, for the preview. */
  preview(s: Session, change: ChangeSet): Promise<NativeQuery[]>
  apply(s: Session, change: ChangeSet, opts?: ApplyOptions): Promise<ApplyResult>
  /** What the insert form shows before anything is entered: one entry per field the container declares. */
  insertForm(s: Session, container: ObjectRef): Promise<InsertForm>
  /**
   * The identity of each row of a query result as a record of `container` (the one
   * `SqlLanguagePort.editableSource` named); null for a row, or for all of them, that the result's
   * columns do not identify. A member an engine may not have: absent, query results are not editable.
   */
  identify?(
    s: Session,
    container: ObjectRef,
    columns: readonly ColumnMeta[],
    rows: readonly (readonly Cell[])[],
  ): Promise<(RecordId | null)[]>
  /**
   * Find and replace in one text field: the distinct values that hold `find`, what each becomes and
   * how many records hold it. Capability `edit.findReplace`, with `replaceText`. A request with
   * `regex` on a connection without `edit.findReplaceRegex` is refused.
   */
  replacePreview?(s: Session, req: TextReplace): Promise<TextReplacement[]>
  /** Replaces in every record of the container whose field holds `find`; one statement, all or nothing. */
  replaceText?(s: Session, req: TextReplace): Promise<TextReplaceResult>
}

/** A find and replace in one text field of a container (`DataPort.replaceText`). */
export interface TextReplace {
  container: ObjectRef
  field: FieldPath
  /** Matched as it is written, case and accents included; a regular expression of the engine's own when `regex`. */
  find: string
  /** With `regex`, back references are the engine's own (PostgreSQL and SQL Server: `\1`, MySQL: `$1`). */
  replaceWith: string
  regex: boolean
}

export interface TextReplacement {
  original: string
  replaced: string
  /** The records that hold the original. */
  count: number
}

export interface TextReplaceResult {
  /** Records changed. */
  affected: number
  executed: NativeQuery[]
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
