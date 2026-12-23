# Multi-engine architecture

BetterMyAdmin talks to MySQL and MariaDB only. This document is the design of record for supporting several database engines in one installation: PostgreSQL first, with a document database (MongoDB) as the test of whether the design is general enough. It describes the target, the order of work and the rules that hold from now on. Phase 0 (this document, the `Servers[i].engine` directive and the `server/driver-import` rule) is done, and phase 1 has started: see [phase 1 progress](#phase-1-progress) for what exists.

The interfaces in this document are **version 0**. They are frozen only after two SQL engines and one throwaway document engine have been written against them ([phases](#phases)). Until then a change to them is a change to this document in the same commit.

## Goals and non-goals

Goals:

- One installation lists MySQL, MariaDB and PostgreSQL servers side by side; each `Servers[i]` has one engine, and the shell, tabs, grid, editor, preferences and themes are the same for all of them.
- phpMyAdmin parity for MySQL and MariaDB is untouched. Every step of the migration is gated by the existing parity, integration and browser suites, and existing URLs keep working.
- Adding an engine means adding one package that declares what it supports. Code outside engine packages never asks which engine it is talking to.
- PostgreSQL reaches the depth of a dedicated tool (schemas, sequences, roles, extensions, policies), taking pgAdmin's features as the reference, not the lowest common denominator of two engines.
- The same sign-on (SSO) deployment works for every engine.

Non-goals:

- Cross-engine queries, or copying a table between servers of different engines in one step. (A migration helper that maps types for review may come later as a feature of its own.)
- A generic SQL builder that hides dialects. Each engine writes its own SQL.
- pgAdmin's layout (a deep tree with a modal dialog per object). PostgreSQL pages use BetterMyAdmin's table-centred pages.
- PostgreSQL forks (CockroachDB, YugabyteDB, Redshift) in the first releases. They become flavours of the PostgreSQL engine when someone needs them.
- MongoDB support itself. Only the properties of the design that make it possible are in scope.

## Principles

1. **One selection point.** A configured server resolves to an engine object once (`engineOf(server)`). Nothing else branches on the engine id.
2. **A narrow mandatory core.** Connect, list objects, read and edit records, describe types, report capabilities. Everything an engine may lack is outside the core.
3. **Optional feature ports that are absent, not stubbed.** `engine.feature('accounts')` returns the port or `null`, as `MetadataDriver`'s members already do (`packages/metadata/src/driver.ts`). There are no methods that throw "not supported".
4. **Capabilities are a closed, positive vocabulary in three scopes**: static per engine, computed per connection, and attached to an object. A key that is not declared is off. The client receives capabilities as data and never sees an engine name in a condition.
5. **Forks are flavours, not engines.** MariaDB and Percona are flavours of `mysql`. Flavour and version feed the capability computation and the choice of catalogue query inside the engine package.
6. **Engines own their object kinds.** Sequences, extensions and policies belong to PostgreSQL, events and partitions to MySQL. The shared model does not grow a field for each.
7. **No query-language predicate text crosses the API.** A row is addressed by an opaque identity token the engine issued, an edit is a change set, a filter is a tree. SQL `WHERE` strings stay inside the engine. This is the rule a document engine depends on.
8. **The boundary is serialisable.** Every value that crosses an engine port is plain JSON or a stream of it, so an engine can run in another process. The MongoDB driver's licence requires that ([licences](#borrowing-and-licences)).
9. **Exact values.** An engine returns the server's own text or bytes for a value, never a JavaScript number or `Date`. The MySQL connection already works this way (`typeCast: false`, `packages/engine-mysql/src/server/connection/connection.ts`).

## Where the code lives

Engines are workspace packages, not a new top-level directory. `pnpm-workspace.yaml`, the convention checker (`repoFiles` in `tools/conventions/src/check.ts`) and the Vitest projects already cover `packages/*`, and the MySQL knowledge that exists today is already in packages.

| Package | Contents | May import |
|---|---|---|
| `packages/engine-api` | The interfaces of this document, the capability vocabulary, `ObjectRef` helpers, the cell, filter and change-set types with their validators, `defineEngine`, and later the conformance suite (`@bettermyadmin/engine-api/conformance`). Types and pure functions only. | nothing |
| `packages/engine-mysql` | The MySQL-family engine. `src/descriptor/` (browser-safe) and `src/server/` (connector, catalogue, data port, feature ports). | `engine-api`, `mysql2`, `sql-gen`, `sql-lexer`, `mysql-types`, `kbs` |
| `packages/engine-postgresql` | The PostgreSQL engine, same two halves (`src/descriptor/`, `src/server/`); catalogue queries in `src/server/sql/<area>/<min version>/` | `engine-api`, `pg` and its companions, `pg-sql`, `pg-ddl` |
| `packages/engine-mssql` | The SQL Server engine, same two halves; the mandatory core and the `sqlLanguage` port ([notes](#sql-server-engine-notes)). Not in the registry yet. | `engine-api`, `tedious`, `mssql-sql` |
| `packages/mssql-sql` | T-SQL as text: lexer, batch splitter (`GO`), batch classification, row-limit and count rewrites, quoting, redaction. No dependency. | nothing |
| `packages/engine-sqlite` | The SQLite engine, same two halves; the mandatory core and the `sqlLanguage`, `definitions`, `ddl` and `normalization` ports ([notes](#sqlite-engine-notes)). | `engine-api`, `node:sqlite`, `sqlite-sql` |
| `packages/sqlite-sql` | SQLite's SQL as text: lexer, statement splitter (a trigger with its body is one statement), classification, row-limit and count rewrites, quoting, and what a stored `CREATE` statement says that no PRAGMA reports. No dependency. | nothing |
| `apps/server/src/engines/registry.ts` | `engineOf(server)`: the map from `Servers[i].engine` to an engine object. The one selection point. | the engine packages |

`engine-api` itself has two entry points: `@bettermyadmin/engine-api` is what the web app may bundle (the descriptor, capabilities, `ObjectRef`, cells, filters, change sets and the data model of the ports), and `@bettermyadmin/engine-api/server` adds `Engine`, the ports, the sign-on types, `defineEngine` and `createEngineRegistry`. It has no dependency, not even on `contracts`: the contracts will import its types, not the other way round.

Each engine package has two entry points, laid out the same way in every engine. `@bettermyadmin/engine-<id>/descriptor` is `src/descriptor/index.ts`: safe to bundle into the web app (identity, connection form, query languages, static capabilities, identifier quoting for previews). `@bettermyadmin/engine-<id>` is `src/server/index.ts`: the server half, which re-exports the descriptor half. The split follows what `apps/web` needs today from `sql-gen` (`backquote`) and `mysql-types` (`typeGroupLabel`).

The default entry point is the half its main consumer loads, and that differs on purpose between the two kinds of package. An engine package is loaded by the registry, on the server, so its bare name is the server half and the browser has to ask for `/descriptor` by name. `engine-api` is loaded by both sides and mostly for its data model, so its bare name is the browser-safe model and the server asks for `/server`. In both, the sub-path names the half it gives, and `engine/descriptor-is-browser-safe` checks the browser half of each (`src/descriptor/` in an engine, `src/index.ts` in `engine-api`). An engine may export more browser-usable sub-paths beside these (`engine-mysql/language`); PostgreSQL's SQL as text is its own package, `pg-sql`.

`sql-gen`, `sql-lexer`, `mysql-types` and `kbs` keep their names and places. They are MySQL-specific by construction and become dependencies of `engine-mysql`; moving them would only produce churn. The MySQL connection layer (pools, `Conn`, the control link, the engine's `Connector` and `Session`) is in `engine-mysql/src/server/connection/`, moved there from `apps/server/src/db/` in phase 1 with the `server/driver-import` rule's allowed directory. What it needs from the application (the `MYSQL_ERROR` envelope, the message of a failed connection, the request's scope, the background work of a login) comes through the `MysqlHost` object the application passes in (`apps/server/src/engines/mysql-host.ts`); the package imports nothing from the application.

Server feature directories stay organised by page area (`browse/`, `table/`, `database/`, …). Those that are neutral logic with MySQL SQL mixed in are split over time into a page service that calls engine ports, and the SQL, which moves into the engine package. Directories for features that only MySQL has (`privileges/`, `server-admin/`, `pmadb/`, the events, partitions, tracking and maintenance files) are not rewritten: they become the MySQL engine's feature ports and page services, reached only when the capability is present.

## The engine boundary

```ts
/** Resolved once per configured server. Stateless: connections are sessions passed to each call. */
interface Engine {
  readonly id: EngineId                       // 'mysql' | 'postgresql' | …
  readonly descriptor: EngineDescriptor
  readonly connector: Connector
  readonly catalog: Catalog
  readonly data: DataPort
  readonly types: TypeCatalog
  /** Connection scope: flavour, version and the user's privileges decide. Cached per login. */
  capabilities(session: Session): Promise<CapabilitySet>
  /** An optional port, or null when this engine does not have the feature at all. */
  feature<K extends keyof FeaturePorts>(key: K): FeaturePorts[K] | null
}

/** Browser-safe half: no driver, no Node APIs. */
interface EngineDescriptor {
  readonly id: EngineId
  /** 'MySQL', 'PostgreSQL': shown as the server badge. */
  readonly label: string
  /** Namespace levels between the server and a record container. */
  readonly namespaces: readonly NamespaceKind[]   // mysql: ['database']; postgresql: ['database', 'schema']
  /** The record container kinds (what Browse opens). */
  readonly containers: readonly string[]          // ['table', 'view'] | ['table', 'view', 'matview', 'foreign'] | ['collection']
  /** The other kinds of object a search finds by name, in the order a search form lists them. */
  readonly searchKinds?: readonly string[]        // ['sequence', 'function', 'procedure', 'type']
  readonly defaultPort: number
  /** Extra per-server settings the engine reads from `Servers[i]` (name, type, default). */
  readonly connectionSettings: readonly SettingSpec[]
  /** Query languages of the editor; the first is the default. */
  readonly languages: readonly QueryLanguage[]
  /** Engine scope: true before any connection exists (login form, server list). */
  readonly staticCapabilities: readonly CapabilityKey[]
  /** Identifier quoting for client-side previews only; statements are generated on the server. */
  quoteIdentifier(name: string): string
}

interface QueryLanguage {
  readonly id: string                             // 'sql:mysql', 'sql:postgresql', later 'mongodb:shell'
  readonly label: string
  /** The CodeMirror language pack the web app loads for it. */
  readonly editor: 'sql-mysql' | 'sql-postgresql' | 'json' | 'javascript'
}
```

### Connector and sessions

```ts
type Scope =
  | { level: 'server' }                           // server-wide pages; PostgreSQL uses the maintenance database
  | { level: 'namespace'; path: readonly RefSegment[] }   // a database (and schema): what `USE db` is today

interface Connector {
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
  normaliseError(e: unknown): EngineError | null
}

interface OpenRequest {
  loginKey: string                                // session id + server index, as today
  server: ServerConfig
  creds: Credentials
  scope: Scope
  locale?: string
  log: StatementLog
}

interface ServerIdentity {
  flavor: string                                  // 'mysql' | 'mariadb' | 'percona' | 'postgresql'
  version: string                                 // as the server prints it
  versionInt: number                              // 80402, 190000
  comment: string
}

type TransactionStatus = 'idle' | 'open' | 'failed'

interface Session {
  /** The configured server; `server.index` is what an ObjectRef carries. */
  readonly server: ServerConfig
  readonly identity: ServerIdentity
  readonly scope: Scope
  readonly target: SessionTarget                  // what cancel() needs (thread id, backend pid)
  /** Engine-private facts of the connection that the engine's own ports read. Generic code does not read them. */
  readonly settings: Readonly<Record<string, string>>   // mysql: sqlMode, collation, charset; postgresql: database, standardConformingStrings
  /** As of the last statement; null when the engine does not know (capability 'query.transactionStatus'). */
  readonly transaction: TransactionStatus | null
  execute(query: NativeQuery, opts?: ExecuteOptions): AsyncIterable<ResultItem>
  release(): void
  /** Closes the connection instead of returning it to the pool. */
  destroy(): void
}

interface ExecuteOptions {
  label?: string                                  // stable statement label, as conn.query(sql, label)
  /** Stream rows instead of buffering them (exports). One statement only. */
  unbuffered?: boolean
  maxRows?: number
  signal?: AbortSignal
  /** The statement may read and must not change anything (capability `query.readOnly`, revision 5). */
  readOnly?: boolean
}
```

`execute` with text that holds several statements (capability `query.multi`) yields one `columns`/`rows`/`done` group, or one `done`, per statement that ran. The first statement that fails ends the run with an `error` item. Whether the statements before it took effect, and whether their results are yielded, is the engine's: MySQL runs them one after the other, so they took effect and their results come first; PostgreSQL runs the text as one implicit transaction, so nothing took effect and the error is the only item. A caller that needs a result and an error per statement (the console) splits the text with the `sqlLanguage` port and executes the statements one by one. With `unbuffered`, text that holds more than one statement is refused: the session yields a single `error` item (`kind: 'other'`) and runs nothing. A failure of a statement is always an `error` item, never a rejection.

`Connector.open` replaces `PoolManager.acquire` followed by `selectDb`. MySQL keeps one pool per login and issues `USE` for a namespace scope; PostgreSQL keys its pools by `(login, database)`, sets `search_path` for a schema scope and keeps one maintenance connection per login for the server scope. `probe`, the minimum-version gate and the post-connect statements (`postConnect` in `pool-manager.ts`, `MysqlMinVersion` in `auth/login.ts`) move behind `probe` and `open`. The "dirty session" decision (`changesSessionState` in `connection.ts`) becomes the engine's business behind `release`.

Engine code inside its own package uses richer private helpers on its sessions (`query`, `rows`, `value`, prepared statements). The `Session` above is only what generic code may use.

### Object addressing

```ts
type NamespaceKind = 'database' | 'schema'
interface RefSegment { kind: string; name: string }

/** The address of anything below a server. Ordered from the outermost namespace inwards. */
interface ObjectRef {
  server: number
  path: readonly RefSegment[]
}
// MySQL       [{database: 'shop'}, {table: 'orders'}]
// PostgreSQL  [{database: 'shop'}, {schema: 'public'}, {table: 'orders'}, {column: 'total'}]
// MongoDB     [{database: 'shop'}, {collection: 'orders'}]
```

`packages/engine-api` provides `refDatabase(ref)`, `refSchema(ref)`, `refContainer(ref)`, `refKey(ref)` (a canonical string for map keys and for the local metadata store) and `refEquals`. `ObjectRef` replaces the `(db, table)` pairs in contracts, `DbRef` in `apps/web/src/lib/api.ts`, the `db_name`/`table_name` keys of the local store and `GSchema.db` in `packages/graph-export`.

The sidebar uses a generic node, loaded lazily:

```ts
interface TreeNode {
  ref: ObjectRef
  kind: string                                    // engine-defined: 'database', 'schema', 'table', 'sequence', 'role', 'group', …
  label: string
  icon: string                                    // a name from the UI kit's icon set
  hasChildren: boolean
  /** Object scope: what can be done with this node ('browse', 'rename', 'drop', 'create-child:table'). */
  features: readonly string[]
  badges?: readonly { text: string; title?: string }[]
  /** Paging of the children list, as MaxNavigationItems does today. */
  page?: { pos: number; total: number | null }
}
```

For MySQL the existing tree keeps being produced by `apps/server/src/navigation` (a port of phpMyAdmin's node classes, compared with phpMyAdmin by the navigation parity suite) and is mapped onto `TreeNode` at the edge. `NavNodeKind` and `NavContainer` in `packages/contracts/src/navigation.ts` stop being closed enums. PostgreSQL hides `pg_catalog`, `information_schema`, `pg_toast*` and `pg_temp_*` unless a preference shows system schemas.

### Catalog

```ts
interface Catalog {
  children(s: Session, parent: ObjectRef | null, req: ChildrenRequest): Promise<TreeNode[]>
  exists(s: Session, ref: ObjectRef): Promise<boolean>
  /** Columns, keys, indexes and relations of a record container. */
  describe(s: Session, ref: ObjectRef): Promise<ContainerDescription>
  /** Names for completion and the object search. */
  search(s: Session, scope: ObjectRef, req: { text: string; kinds?: string[]; limit: number }): Promise<TreeNode[]>
  completion(s: Session, scope: ObjectRef): Promise<CompletionSchema>
}

interface ContainerDescription {
  ref: ObjectRef
  kind: string
  /** 'declared': from the catalogue. 'inferred': sampled (documents). 'none'. */
  provenance: 'declared' | 'inferred' | 'none'
  comment: string | null
  fields: FieldDescription[]
  keys: KeyDescription[]                          // primary and unique
  indexes: IndexDescription[]
  relations: RelationDescription[]                // foreign keys; engines without them return []
  /** References from other containers to this one, each with its `source`. */
  referencedBy: RelationDescription[]
  /** Conditions every record must meet: CHECK constraints, a collection's validator. */
  checks: CheckDescription[]
  rowEstimate: { value: number; quality: 'exact' | 'estimated' } | null
  features: readonly string[]
  /** Engine-specific facts the engine's own pages read (owner, storage, sizes). */
  native?: Record<string, unknown>
}

interface RelationDescription {
  name: string | null
  fields: FieldPath[]
  target: ObjectRef
  targetFields: FieldPath[]
  onUpdate: string | null
  onDelete: string | null
  /** null: checked with each statement, never later. 'immediate': the same, unless the transaction defers it. 'deferred': when the transaction ends. */
  deferrable: 'immediate' | 'deferred' | null
  /** The container that holds the reference; given in `referencedBy`. */
  source?: ObjectRef
  native?: Record<string, unknown>
}

interface CheckDescription {
  name: string | null
  expression: string                              // the condition as the engine prints it
  native?: Record<string, unknown>
}

interface FieldDescription {
  path: readonly string[]                         // ['total'], or ['address', 'city'] in a document
  nativeType: string                              // 'int unsigned', 'numeric(10,2)', 'timestamptz'
  rep: Representation
  nullable: boolean | null
  default: string | null                          // the engine's expression text
  generated: boolean
  comment: string | null
  /** Engine-specific attributes the engine's own pages read (collation, extra, identity, …). */
  native: Record<string, unknown>
}
```

`describe` is the neutral reader that the data-only export writers, `packages/schema`, `packages/graph-export` and the suggested-relations rules need. It replaces what they take today from `TableReader` (`apps/server/src/table/read.ts`), `NavDbi` (`navigation/dbi.ts`) and `tables.ts` in `packages/export`. The engine's own structure pages read more than this through the `ddl` port.

### Queries and results

```ts
interface NativeQuery {
  language: string                                // a QueryLanguage id of the engine
  text: string
  /** Positional parameters, as text. */
  params?: readonly (string | null)[]
}

type ResultItem =
  | { kind: 'columns'; columns: ColumnMeta[] }    // starts a tabular result
  | { kind: 'rows'; rows: Cell[][] }              // batches; may repeat
  | { kind: 'documents'; documents: CellMap[] }   // records without fixed columns
  | { kind: 'done'; affected: number | null; insertId: string | null; message: string | null; ms: number }
  | { kind: 'notice'; level: 'info' | 'warning'; message: string; code?: string }
  | { kind: 'error'; error: EngineError }

interface ColumnMeta {
  name: string
  nativeType: string
  rep: Representation
  nullable: boolean | null
  /** Where the value comes from, when the engine knows: decides whether the result is editable. */
  source: { container: ObjectRef; field: string } | null
  /** Engine-private metadata, read only by that engine's code (MySQL: type number, flags, charsetNr). */
  native?: unknown
}

/** Never a JavaScript number. Text is the server's own rendering of the value. */
type Cell =
  | null
  | string
  | { b64: string; bytes: number }                // binary
  | { list: Cell[] }                              // arrays, when the engine returns them structured
  | { map: CellMap }                              // documents and records
  | { t: string; v: string }                      // a tagged scalar the text alone would not identify (ObjectId, Decimal128)
type CellMap = { [field: string]: Cell }
```

The first three variants of `Cell` are today's `Cell` in `packages/contracts/src/common.ts`, so the MySQL path does not change shape. `Field` in `packages/contracts/src/query.ts` (a port of phpMyAdmin's `FieldMetadata`) becomes `ColumnMeta.native` for MySQL and is read only by MySQL page code. `QueryResult.header` (`affectedRows`, `insertId`, `info`) becomes the `done` item; `SHOW WARNINGS` output becomes `notice` items.

A SQL console needs more than `execute`: splitting a script, classifying statements, adding a row limit, deciding editability. That is the `sqlLanguage` port, because a document engine has none of it.

### Data port

```ts
interface DataPort {
  browse(s: Session, req: BrowseRequest): Promise<BrowsePage>
  /** 'exact' counts, 'estimate' answers from statistics, 'auto' (the default) is the engine's choice, told by Count.quality. */
  count(s: Session, req: Pick<BrowseRequest, 'container' | 'filter'> & { mode?: CountMode }): Promise<Count>
  /** One record by identity, whole (the edit form, a truncated grid cell). */
  get(s: Session, container: ObjectRef, id: RecordId): Promise<RecordData | null>
  /** The native statements a change set would run, for the SQL preview. */
  preview(s: Session, change: ChangeSet): Promise<NativeQuery[]>
  apply(s: Session, change: ChangeSet, opts?: ApplyOptions): Promise<ApplyResult>
  /** What the insert form shows before anything is entered: one entry per field the container declares. */
  insertForm(s: Session, container: ObjectRef): Promise<InsertForm>
}

interface BrowseRequest {
  container: ObjectRef
  filter: Filter | null
  sort: readonly { field: FieldPath; dir: 'asc' | 'desc' }[]
  page: { offset: number; limit: number } | { after: string | null; limit: number }
  projection?: readonly FieldPath[]
  /** Cut long text and binary values at this many characters; the full value comes from get(). */
  truncate?: number
}

type FieldPath = readonly string[]
type Filter =
  | { and: Filter[] } | { or: Filter[] } | { not: Filter }
  | { field: FieldPath; op: string; value?: Cell; values?: Cell[] }   // op: one the field's type declares
  | { text: string; fields: FieldPath[] }         // capability 'filter.text': the text of one of the fields contains it
  | { raw: NativeQuery }                          // capability 'filter.raw'; never sent by the grid's own controls

interface BrowsePage {
  columns: ColumnMeta[] | null                    // null for documents
  records: RecordData[]
  next: string | null                             // cursor paging
  count: Count | null
}
interface RecordData {
  /** null when the engine cannot address this record (no key and no fallback). */
  id: RecordId | null
  values: Cell[] | CellMap
  /** The fields whose value was cut by `truncate`; absent when none was. A cut value is never written back. */
  truncated?: readonly FieldPath[]
}
type CountMode = 'auto' | 'exact' | 'estimate'
interface Count { value: number; quality: 'exact' | 'estimated' | 'unknown' }

/** Opaque to everything but the engine. Signed with the login's HMAC secret by the app. */
type RecordId = string

interface ChangeSet {
  container: ObjectRef
  changes: readonly Change[]
}
type Change =
  | { op: 'insert'; values: FieldValue[] }
  | { op: 'update'; id: RecordId; set: FieldValue[]; unset?: FieldPath[] }
  | { op: 'replace'; id: RecordId; record: CellMap }
  | { op: 'delete'; id: RecordId }
interface FieldValue {
  field: FieldPath
  value: Cell
  /** A function of the type catalogue applied to the value (NOW(), UUID(), ST_GeomFromText). */
  fn?: string
  /** Use the field's default. */
  useDefault?: boolean
}
interface ApplyOptions {
  /** Return each inserted or updated record as stored (defaults, generated values, triggers applied). Capability 'edit.returning'. */
  returning?: boolean
}
interface ApplyResult {
  /** 'all': one transaction. 'each': changes are applied one by one. */
  atomicity: 'all' | 'each'
  results: { affected: number; id: RecordId | null; record?: RecordData; error?: EngineError }[]
  executed: NativeQuery[]
}

interface InsertForm {
  container: ObjectRef
  fields: InsertFormField[]                       // in the container's field order; [] without declared fields
}
interface InsertFormField {
  path: FieldPath
  nativeType: string
  nullable: boolean | null
  default: string | null                          // the engine's expression text, not a value
  /** The engine numbers the field: 'always' takes no value, 'by-default' takes one when given. */
  identity: 'always' | 'by-default' | null
  generated: boolean                              // computed from other fields, never entered
  /** What the form starts with: 'default' leaves the field out, 'null' sets null, 'value' needs input. */
  initial: 'default' | 'null' | 'value'
  editable: boolean
  native?: Record<string, unknown>
}
```

`RecordId` replaces `GridRow.where` and `whereSig`, `SaveRowsRequest.rows[].whereClause` and `DeleteRowsRequest.where[]` (`packages/contracts/src/grid.ts`, `insert-edit.ts`). The MySQL engine encodes in it the unique-key condition that `packages/sql-gen/src/where.ts` builds today, so the statements it generates, and that the parity suites compare, stay the same. PostgreSQL encodes the primary key, else a usable unique index, else `ctid` plus the row's values, valid for the page it came from ([open decision 6](#open-decisions)). MongoDB encodes `_id`.

The MySQL browse page keeps its server-rendered cells (`apps/server/src/browse/grid.ts`: classes, truncation, transformations, links), because that rendering is what is compared with phpMyAdmin. It becomes a page service on top of `DataPort` and the type catalogue. PostgreSQL uses the same service with its own type catalogue; what does not apply (MySQL transformations keyed by `pmadb` column info) is absent through capabilities.

### Type catalogue

```ts
type Representation =
  | 'integer' | 'decimal' | 'float' | 'boolean' | 'text' | 'bytes'
  | 'date' | 'time' | 'timestamp' | 'interval' | 'json'
  | 'array' | 'record' | 'enum' | 'geometry' | 'opaque'

interface TypeCatalog {
  /** The types the column form offers, grouped, for this connection (domains, enums and extension types included). */
  list(s: Session, scope: ObjectRef): Promise<TypeGroup[]>
  /** Never fails: an unknown type is 'opaque'. On a session: enums, domains and extension types are in the connection's catalogue. */
  describe(s: Session, scope: ObjectRef, nativeType: string): Promise<TypeInfo>
}
interface TypeInfo {
  nativeType: string
  rep: Representation                             // 'opaque' always works and edits as text
  editor: 'text' | 'textarea' | 'number' | 'checkbox' | 'date' | 'time' | 'datetime' | 'select' | 'json' | 'binary' | 'geometry'
  /** Filter operators of the search form and the grid filter, in display order. */
  operators: readonly { op: string; label: string; operands: 0 | 1 | 2 | 'list' }[]
  /** Functions the insert form offers for this type, by the name FieldValue.fn takes. */
  functions: readonly TypeFunction[]
  enumValues?: readonly string[]
  alignRight: boolean
}
interface TypeFunction {
  name: string                                    // 'NOW()', 'gen_random_uuid()', 'md5'
  /** true: applied to the entered value (md5(value)). false: stands in place of a value (NOW()). */
  takesValue: boolean
}
```

`packages/mysql-types` is the MySQL type catalogue as it stands. The lists it produces already reach the client as data (`ColumnFormOptions.types`, `InsertFormResponse.functions`, `SearchColumn.operators` in `packages/contracts`), so the client needs no change to show another engine's types. The PostgreSQL catalogue is built from `pg_type` when the session opens.

### Capabilities

```ts
type CapabilityKey = (typeof CAPABILITIES)[number]
interface CapabilitySet {
  has(key: CapabilityKey): boolean                // an unknown key throws
  all(...keys: CapabilityKey[]): boolean
  any(...keys: CapabilityKey[]): boolean
  toJSON(): CapabilityKey[]                       // what the client receives
}
```

The vocabulary is one constant in `packages/engine-api`. A key names a product feature, not a piece of syntax. A dotted key implies its parents. The initial list:

| Area | Keys |
|---|---|
| Structure | `schemas`, `structure.create`, `structure.alter`, `structure.rename`, `structure.comments`, `structure.compare`, `structure.duplicate` (a container or a database is copied, `DdlPort.copy`), `structure.empty` (every record of a container is removed, `DdlPort.empty`), `structure.normalize` (the normalization wizard, `NormalizationPort`), `ddl.transactional`, `ddl.preview` |
| Queries | `query.sql`, `query.multi`, `query.cancel`, `query.explain`, `query.explain.visual`, `query.explain.analyze` (a plan of a statement that really ran), `query.profiling`, `query.format`, `query.lint`, `query.session` (a sticky session per console tab), `query.transactionStatus` (the session knows whether a transaction is open or failed), `query.readOnly` (a statement can be run so that the server refuses whatever it would change), `query.defaultSchema` (a session opened on a schema looks up unqualified names there first; PostgreSQL) |
| Records | `edit.rows`, `edit.keyless`, `edit.unset`, `edit.replace`, `edit.returning` (a change returns the record as stored), `edit.explicitIdentity` (an insert may give a value to a field numbered on request), `edit.version` (records carry a version a change can be tied to), `edit.findReplace` (text is found and replaced in one field of every record, `DataPort.replaceText`), `edit.findReplaceRegex` (also by a regular expression, revision 6), `filter.raw`, `filter.text` (a filter can look for a text in several fields at once, whatever their types), `types.spatial` (spatial values travel as the text of their bytes and can be prepared for a map), `count.exact`, `count.estimate`, `paging.offset`, `paging.cursor`, `transactions` |
| Object kinds | `objects.view`, `objects.matview`, `objects.routine`, `objects.trigger`, `objects.event`, `objects.sequence`, `objects.type`, `objects.extension`, `objects.partition`, `objects.policy`, `objects.index`, `objects.foreignKey`, `objects.foreignTable`, `objects.synonym` |
| Accounts | `accounts`, `accounts.hosts` (`user@host`), `accounts.roles`, `accounts.memberships`, `accounts.changeOwnPassword`, `accounts.locking`, `accounts.authPlugins` (the authentication plugin of an account can be chosen), `accounts.activeRoles` (privileges held through the session's active roles count) |
| Sign-on | `signon.provision` (this connection may create and lock logins) |
| Server | `activity`, `activity.cancel`, `activity.terminate`, `activity.progress` (the session list reports progress), `storageEngines.disabled`, `settings`, `settings.write`, `status`, `status.advisor`, `status.statements` (per-statement statistics), `replication`, `binlog`, `storageEngines`, `charsets`, `plugins`, `maintenance` |
| Transfer | `export.nativeDump`, `import.nativeDump`, `import.bulk` (LOAD DATA, COPY FROM), `export.bulk` (COPY TO) |
| Stored metadata | `metadata.pmadb` (phpMyAdmin configuration storage on this server), `metadata.tracking`, `metadata.centralColumns`, `metadata.designer` |

`objects.type` covers every kind of user-defined type (enums, domains, composites, ranges): which kinds exist is data of the `ddl` port's `kinds()`, not one key per kind. How `count` answers is data of the request (`mode`); `count.exact` and `count.estimate` say which modes a connection has.

The three scopes:

- **Engine scope**: `descriptor.staticCapabilities`. Known before connecting; renders the login form and the server list.
- **Connection scope**: `engine.capabilities(session)`, computed from flavour, version and the user's privileges, and delivered in `ServerScope` (`GET /api/servers/:s`). It replaces `isMariaDb` and `versionInt` as what the client decides on. `ServerCapabilities` (`isSuperUser`, `hasBinaryLogs`, …) stays as the MySQL engine's own payload.
- **Object scope**: `features[]` on tree nodes, `ContainerDescription` and scope payloads ("this table's storage engine has foreign keys", "this view is updatable").

What depends on a type (operators, editors, functions) is in the type catalogue, not in flags.

Inside `engine-mysql`, version conditions are written with one helper, `since({ mysql: 80011, mariadb: 100402 })` (`null` for never), in place of expressions such as `isMariaDb ? v >= 100402 : v >= 50706`. Outside engine packages, `isMariaDb`, `versionInt` and engine ids are not read; see [convention rules](#convention-rules).

### Feature ports

```ts
interface FeaturePorts {
  sqlLanguage: SqlLanguagePort
  ddl: DdlPort
  accounts: AccountsPort
  activity: ActivityPort
  settings: SettingsPort
  status: StatusPort
  maintenance: MaintenancePort
  explain: ExplainPort
  nativeDump: NativeDumpPort
  replication: unknown        // MySQL only: the existing server-admin services, typed by engine-mysql
  spatial: SpatialPort        // spatial values prepared for a map ('types.spatial'; see PostGIS below)
  compare: ComparePort
  jobs: JobsPort              // jobs the server runs on a schedule (PostgreSQL: pg_cron); capability `jobs`
}

/** `format` and `lint` are members an engine may not have ('query.format', 'query.lint'): absent, never a function that throws. */
interface SqlLanguagePort {
  /** Any name as one quoted identifier. '*' is the identifier named `*`. An empty name throws a RangeError. */
  quoteIdentifier(name: string): string
  quoteLiteral(value: string, s: Session): string
  qualify(ref: ObjectRef): string
  /** The statements of a script in order, empty ones left out. */
  split(text: string, s: Session, opts?: SplitOptions): SplitStatement[]
  /** Kind of statement, whether it returns rows, whether a row limit can be added, what it changes. */
  classify(statement: string, s: Session): StatementInfo
  /** The statement with a row limit, an offset or another order; null when it cannot be rewritten that way. */
  rewrite(statement: string, opts: RewriteOptions, s: Session): string | null
  /** The single container a result's rows come from, with the fields of one of its keys among the columns: the result is editable. */
  editableSource(statement: string, columns: readonly ColumnMeta[], s: Session, catalog: Catalog): Promise<ObjectRef | null>
  format?(text: string, s: Session, opts?: FormatOptions): string
  lint?(text: string, s: Session, opts?: LintOptions): LintMessage[]
  /** A filter tree as a condition of this language, complete as text: values are literals written with the session's quoting rules. */
  compileFilter(filter: Filter, container: ContainerDescription, s: Session): Promise<string>
}

interface SplitStatement {
  text: string                                    // the statement without its delimiter
  start: number                                   // script.slice(start, end) === text; UTF-16 code units
  end: number
}
interface SplitOptions { delimiter?: string }     // the delimiter the script starts with, where scripts can change it
interface FormatOptions { singleLine?: boolean }
interface LintOptions {
  context?: string                                // what the text is the body of: 'routine', 'trigger', 'event'
  messages?: Readonly<Record<string, string>>     // translations of the engine's own messages, by its message id
}
interface RewriteOptions {
  limit?: number
  offset?: number                                 // goes with `limit`: an offset without one is not rewritten
  orderBy?: readonly { column: string; dir: 'asc' | 'desc' }[]   // replaces the order; `column` is a column of the result
}
interface StatementInfo {
  /** The command, upper case and one word: the first keyword ('SELECT', 'CREATE', 'VACUUM', 'WITH'), under the parser's name for it. '' for empty text. */
  type: string
  returnsRows: boolean
  pageable: boolean                               // `rewrite` can add a row limit
  effect: 'read' | 'data' | 'structure' | 'session' | 'other'
  standalone: boolean                             // not inside a transaction block, not with other statements
  switchesTo: ObjectRef | null                    // USE db
  reloads: boolean                                // the object tree may have changed
  target: ObjectRef | null                        // the one container it reads or changes, when the engine can tell
  native?: Record<string, unknown>                // what the engine's parser knows beyond this
}
interface LintMessage {
  severity: 'error' | 'warning'
  message: string                                 // plain text, never markup
  near: string | null                             // the piece of the text the message is about
  from: number                                    // UTF-16 code units
  to: number
}

interface DdlPort {
  /** The object kinds this engine manages, with their property schema and allowed actions. */
  kinds(s: Session): ObjectKindSpec[]
  list(s: Session, parent: ObjectRef, kind: string): Promise<ObjectSummary[]>
  properties(s: Session, ref: ObjectRef): Promise<ObjectProperties>
  /** The statement that would recreate the object (SHOW CREATE; reconstructed from pg_catalog). */
  definition(s: Session, ref: ObjectRef): Promise<NativeQuery[]>
  /** create (before = null), alter, or drop (after = null): the script, without running it. */
  script(s: Session, change: { ref: ObjectRef; before: ObjectProperties | null; after: ObjectProperties | null }): Promise<NativeQuery[]>
  dependencies?(s: Session, ref: ObjectRef): Promise<{ dependsOn: ObjectRef[]; dependents: ObjectRef[] }>
}
interface ObjectKindSpec {
  kind: string                                    // 'table', 'sequence', 'extension', 'event', 'policy'
  label: string
  parentKinds: readonly string[]
  actions: readonly ('create' | 'alter' | 'rename' | 'drop' | 'comment')[]
  /** The fields of the create/alter form, as data the generic form renders. */
  properties: readonly PropertySpec[]
}

interface AccountsPort {
  list(s: Session): Promise<AccountSummary[]>
}
// `provisioning` is a port of its own: the LoginProvisioner of "Sign-on across engines"

interface ActivityPort {
  sessions(s: Session): Promise<{ columns: ColumnMeta[]; rows: Cell[][]; idColumn: number }>
  cancel?(s: Session, id: string): Promise<void>
  terminate?(s: Session, id: string): Promise<void>
}
interface SettingsPort {
  list(s: Session): Promise<SettingRow[]>
  set?(s: Session, name: string, value: string): Promise<void>
}
interface StatusPort { snapshot(s: Session): Promise<StatusSnapshot> }
interface MaintenancePort {
  operations(s: Session, ref: ObjectRef): Promise<{ id: string; label: string }[]>   // CHECK/OPTIMIZE; VACUUM/ANALYZE/REINDEX
  run(s: Session, ref: ObjectRef, id: string): AsyncIterable<ResultItem>
}
interface ExplainPort {
  explain(s: Session, q: NativeQuery, opts: { analyze: boolean }): Promise<{ format: 'table' | 'json'; plan: unknown }>
}
interface NativeDumpPort {
  /** Export options the dialog shows, and the writer (MySQL: packages/export's sql plugin). */
  exportOptions(s: Session): PropertySpec[]
  export(s: Session, req: DumpRequest, out: OutputHandler): Promise<void>
  import(s: Session, input: AsyncIterable<Uint8Array>, opts: ImportOptions): AsyncIterable<ResultItem>
}
```

A port is typed loosely where only one engine has the feature (`replication`, the MySQL privileges editor, the advisor): the generic code only needs to know whether it exists, and the engine's own pages import the engine's own types. The rule is the same as for object kinds: shared types cover what two engines share, nothing more.

The `ddl` port is how PostgreSQL gets sequences, extensions and policies without a contract file per kind: a kind is data (`ObjectKindSpec`), the list, form and SQL preview are generic pages driven by it, and an engine adds a dedicated page only where the generic form is not enough (the table structure page). MySQL's existing structure, routine, trigger and event pages stay as they are and are not ported to the generic form.

### Errors

```ts
interface EngineError {
  engine: EngineId
  /** Neutral class the app can act on. */
  kind: 'auth' | 'permission' | 'not-found' | 'conflict' | 'syntax' | 'constraint' | 'invalid-value' | 'cancelled' | 'connection' | 'timeout' | 'busy' | 'other'
  message: string                                 // the server's primary message, alone
  detail: string | null                           // what the server adds to it (PostgreSQL's DETAIL)
  hint: string | null                             // the server's suggestion (PostgreSQL's HINT)
  code: string | null                             // errno as text, or the PostgreSQL SQLSTATE
  sqlState: string | null
  /** Character offset of the error in the statement, when the server reports one. */
  position: number | null
  /** Line of the error (1-based) within the unit that ran, when the server reports a line. */
  line: number | null
  statement: string | null
  docUrl: string | null
}
```

`MysqlError` (`apps/server/src/http/errors.ts`) stays the MySQL engine's error and keeps the `MYSQL_ERROR` envelope code, whose `errno` and `sqlstate` fields are compared with phpMyAdmin's output. Other engines answer `ENGINE_ERROR` with the same envelope plus `engine` and `kind`. The app's own decisions (invalidate the login on an authentication failure, the cancelled-statement message, the socket errors of `auth/login.ts`) read `kind`, not `errno`.

`busy` (revision 4) is a lock that was not given in the time allowed: what the statement needs is held by another connection and the engine gave up waiting. Nothing was done and the same request can be made again, which is what tells it from `conflict` (the request itself has to change) and from `timeout` (the statement ran too long). The server answers it with 503.

### Interface revisions

The interfaces above are version 0: they change until MySQL, PostgreSQL and a document engine have each used them ([phases](#phases)). A revision is a batch of changes asked for by engine implementations. Each is recorded here with its reason, and so is each request that was turned down.

**Revision 1** (after the PostgreSQL core and the MySQL SQL-language adapter).

| Change | Reason |
|---|---|
| `Session.server` | A session produced object references (`ColumnMeta.source`, `switchesTo`) without knowing its server's index; each engine kept it privately. The whole `ServerConfig` rather than the index, so a port can read the engine's own `Servers[i]` settings. |
| `Session.settings` | The MySQL language port needs the connection's `sql_mode` to parse and quote; PostgreSQL needs `standard_conforming_strings` to read a string. A bag of text values the engine defines, because no two engines share a key and generic code must not read them. |
| `Session.transaction`, `query.transactionStatus` | PostgreSQL knows after every statement whether a transaction is open or failed, and a console must show it (a failed transaction refuses everything until `ROLLBACK`). Nullable, because `Conn` does not keep what the MySQL protocol reports. |
| `execute`: multi-statement semantics written down; `unbuffered` takes one statement | The two engines differ in a way a caller must know (MySQL keeps what ran before a failure, PostgreSQL rolls the whole text back and yields only the error). A cursor reads one statement; the driver's own refusal names prepared statements, which a user of an export cannot act on. |
| `TypeCatalog.describe(s, scope, nativeType)`, asynchronous | A type is a fact of a connection: an enum's values, a domain's base type and an extension's types are in the database's catalogue. The synchronous form could only answer from a static table and called every such type `opaque`. A document engine has the same need (a collection's validator). |
| `TypeInfo.functions: { name, takesValue }[]` | The insert form must know whether a function replaces the value (`NOW()`) or is applied to it (`md5`), to disable or keep the input. Both engines had the distinction in private tables. |
| `native?` on `ContainerDescription`, `RelationDescription`, `StatementInfo` (and on the new `CheckDescription`, `InsertFormField`) | Fields and indexes already had it. PostgreSQL extended the description type privately for owner, sizes and row security; MySQL's parser knows more about a statement than the neutral fields say. Same rule as elsewhere: read only by the engine's own pages. |
| `ContainerDescription.checks`, `referencedBy`; `RelationDescription.deferrable`, `source` | Not PostgreSQL's alone: MySQL 8.0.16 and MariaDB have CHECK constraints, a document collection has a validator, and "what references this" is what the drop dialog, the designer and the relation view ask on every engine. Deferrability decides whether a change set can be applied in any order. |
| `EngineError.detail`, `hint` | PostgreSQL sends them as separate fields. Folded into `message` they could not be shown apart or left out, and the message no longer matched the server's. |
| `DataPort.count` takes `mode` | "Exact on demand" was in the design and not in the signature. Data of the request, not a capability: `count.exact` and `count.estimate` already say what a connection can do. |
| `RecordData.truncated` | The page said nowhere which values `truncate` had cut, so a client could write a cut value back. On the record, by field path: it survives a projection or reordered columns, it works for a document's nested field, and a record without cut values pays nothing. The alternatives were a parallel index array on the page (PostgreSQL's private form: breaks with documents and is easy to misalign) and a wrapper on every cell (changes `Cell`, which the MySQL grid and the contracts share). |
| `ApplyOptions.returning`, `ApplyResult.results[].record`, `edit.returning` | After an insert or update the grid needs the row as stored (defaults, identity and generated columns, triggers). PostgreSQL has it in the same statement; an engine without it leaves the key off and the caller uses `get`. |
| `DataPort.insertForm` | Both engines compute, per field, what an empty form means (default, identity, generated, required). It is not `describe`: `initial` and `editable` are decisions of the engine, and the form must not load indexes and relations to draw itself. |
| `SqlLanguagePort.split` options; `SplitStatement` offsets specified | MySQL scripts start under a delimiter the caller knows (`DELIMITER` of a previous chunk). The offsets were there and unspecified: now `script.slice(start, end) === text`, in UTF-16 code units. |
| `format`, `lint` optional, with the session and options | PostgreSQL has neither in this build, and a member that throws is what the ports exist to avoid. MySQL's formatter and linter need the parser context of the session, `singleLine`, the editor type and translated messages. |
| `LintMessage.near`; `message` is plain text | The MySQL linter's message is HTML (`… (near <code>…</code>)`). A neutral message is text, and the client decides how to show what it is near. |
| `StatementInfo.type` defined; `reloads`, `target` | `type` was "the leading keyword(s)" and the two engines disagreed (`CREATE` and `CREATE TABLE`). One word, the first keyword; the rest is in `native`. `reloads` and `target` are what the pipeline takes from `parseAnalyze` to refresh the tree and to link a result to its table. |
| `paginate` → `rewrite(statement, { limit?, offset?, orderBy? }, s)` | Sorting an arbitrary result is the same kind of rewrite as limiting it, and both engines have it: MySQL replaces the clause (`replaceClause`), PostgreSQL wraps the query (`withLimit` of `pg-sql`, and a sub-select for the order). One method, so the two are applied in the right order by the engine. An offset without a limit is not rewritten: MySQL has no such clause. |
| `editableSource(statement, columns, s, catalog)`, asynchronous | "With its key present" cannot be decided from the columns alone: the engine reads the container's keys. |
| `compileFilter(filter, container, s)`, asynchronous | Quoting a literal depends on the session, and what an operator means for a field is in the connection's type catalogue. |
| `quoteIdentifier` contract | phpMyAdmin's `backquote` returns `''` and `*` unquoted, which is right inside its own statements and a hole in generic code. The port quotes `*` as a name and throws on an empty one. The MySQL dialect layer keeps `backquote` as it is. |
| Capability keys `objects.foreignTable`, `status.statements`, `export.bulk` | A foreign table is a container kind of its own with its own pages; per-statement statistics (`pg_stat_statements`, `performance_schema` digests) are a page a connection has or not; COPY TO is the counterpart of `import.bulk`. |
| `LoginProvisioner.lockLogin(admin, name, host?)` → `{ changed, terminated }`, `unlockLogin(admin, name, host?)` → `{ changed }` | A timed access grant ends by stopping the login, not by dropping it and what it owns. `ACCOUNT LOCK` in MySQL and MariaDB, `NOLOGIN` in PostgreSQL. The result is what the two provisioners had found they can say: whether anything changed, and how many connections the engine ended (`null`: none, they are the caller's). A login that does not exist is refused, like every other thing a provisioner will not do, so there is no `existed`. |
| `ensureLogin` → `EnsureLoginResult` with `outcome: 'created' \| 'updated' \| 'unchanged'` | PostgreSQL as a superuser can see that the stored password already matches and leaves it; two booleans said that only in combination. `created` and `passwordChanged` stay, because sign-on modules written before read them. |
| `provisioning` feature port; `AccountsPort.provision` removed; `accounts.provisionLogin` → `signon.provision` | Sign-on needs the provisioner long before an engine has account pages. Inside `AccountsPort` it forced PostgreSQL to ship an accounts port with a stub list, and the capability key, by the prefix rule, switched `accounts` on with it. A port and a key of their own say what is there. |
| `loginName(identity, server?: { flavor })` | The limit depends on the flavour (32 characters in MySQL, 80 in MariaDB) and the method has no connection. The caller passes what an earlier session said; without it the engine applies the limit every flavour accepts. A session was not asked for: the policy names a login before one is open. |
| `IdentifyContext { clientIp, peerIp? }` | A source that trusts a header must check the proxy that sent it, which is the socket's peer, not the client address after `TrustedProxies`. |
| `IdentityRejected` exported; "null or throw" written into `identify`; `CallbackResult.setCookies` | The rule existed in the application only. A source that returned null for a forged token would let a weaker source answer. An interactive source clears its state cookie on the way back, and the result had no place for it. |
| `AccessDecision`, `AccessGate`, `SignonPipeline { sources, gate?, policy, requireVerified? }` | The gate is a step of the pipeline like the source and the policy, and a module's configuration should be typed by the interface package, not by the server application. |
| Entry points | See [Where the code lives](#where-the-code-lives): `engine-postgresql` now has the `src/descriptor/` and `src/server/` layout of `engine-mysql`, which is what `engine/descriptor-is-browser-safe` checks. |

Turned down:

| Request | Why not |
|---|---|
| `export.copy`, `import.copy` | A key names a feature, not a piece of syntax. `import.bulk` already was "LOAD DATA, COPY"; its counterpart is `export.bulk`. |
| `objects.domain`, `objects.enum` | `objects.type` covers user-defined types. Which kinds of type an engine has is data of the `ddl` port (`kinds()`), and a key per kind would grow with every engine. |
| A capability key per count mode beyond the two that exist | `count.exact` and `count.estimate` are the modes; `auto` is the absence of a wish. |
| The server index alone on `Session` | The configuration handle includes it and saves each engine a second private field. |
| `StatementInfo.type` with the object kind (`CREATE TABLE`) | Generic code decides on `effect`, `returnsRows`, `pageable` and `reloads`; a two-word type would be parsed again by its readers. It is in `native`. |
| Renaming the engine packages' default entry point to match `engine-api` (bare name browser-safe) | The registry is an engine package's main consumer; see the entry-point rule. The layouts were made the same instead. |
| A `target` for every statement in PostgreSQL | `pg-sql` classifies from the words of a statement and does not resolve names. `target` is "when the engine can tell", and PostgreSQL answers null until it can. |

What an engine had to change for revision 1 is small where the port was already implemented with private extras (PostgreSQL's truncation, count mode, insert defaults and transaction status became the neutral members) and mechanical elsewhere.

**Revision 2** (after the server wiring of PostgreSQL and its administration ports). Every new member is optional, so an engine that has nothing to say changes nothing; `EngineExtras`, which carried the first six rows next to the engine in the registry, is gone.

| Change | Reason |
|---|---|
| `definitions` feature port (`options`, `definition`) and the capability `structure.definitions` | The structure view and the tree need "show me the statements" long before an engine can alter anything. `DdlPort.definition` stays for an engine whose builder has it; a caller that only reads asks for `definitions`. The scope payload keeps `neutral.definitions`, now derived from the capability. |
| `DataPort.identify(session, container, columns, rows)` | The console marks a result editable and needs the `RecordId` of each row; only the engine knows how its identities are made. `SqlLanguagePort.editableSource` says which container, not which records. |
| `Session.account()` → `{ user, privileged }`; `EngineDescriptor.rootAccounts` | `AllowRoot` is checked by name before the connection (`root`, `postgres`) and, for an engine where any role can be a superuser, by asking the server after it. The role a connection runs as can differ from the login name (`SET ROLE`, a pooler); the scope payload shows it. One call, because both come from one statement. |
| `Session.target` | `Connector.cancel` takes a `SessionTarget`; the application had to remember which connection a run without a tab is on. |
| `Session.transaction`: "valid once the iteration of `execute` has ended, also when it ended with an error" | The PostgreSQL driver reports an error before the server's ReadyForQuery; the contract now says when the status may be read. |
| `ExecuteOptions.logAs`, `StatementLog` entries with `redacted` | A statement that carries a secret (`CREATE ROLE … PASSWORD`) must not reach the console history, the query log or an error message as sent. The engine passes the text to show; the entry says that it is not what ran. |
| `ExecuteOptions.contained` | The console tries a statement with a limit first and, when the server refuses that form, sends it as written. Inside an open transaction the refusal aborted the transaction (PostgreSQL), so the second attempt failed with "current transaction is aborted". With `contained` the engine undoes a statement it refused as a syntax error (a savepoint) and nothing else. |
| `ExplainPort.options`, `explain(…, { analyze, options })` → `ExplainResult`, `statement` | The options of a plan (BUFFERS, WAL, SETTINGS, …) differ by engine and version: a `PropertySpec[]` and a bag of values. The result is typed: `tree` with `PlanTree` and `PlanNode` (cost, rows, actual times, exclusive time, conditions), `table` or `json`. `statement` is the preview. |
| `MaintenancePort.operations` → `MaintenanceOperation[]` with `options`; `run(…, options)`, `statement`, `overview` | VACUUM alone has a dozen options. `overview` is the table a maintenance page starts from (dead rows, last vacuum, age). |
| `SettingsPort.scopes`, `set`/`reset`/`preview` with a `SettingScope`, `reload`, `stored` | A setting is changed for the system, the session, or stored for a database or an account, and each engine has some of these. Reset is not "set to the default": it removes the override. |
| `AccountsPort.get`, `changeKinds`, `previewChange`, `applyChange`, `changeOwnPassword`, `privileges`, `grantsTo`, `defaultPrivileges` | The accounts port was a list. A change is `{ kind, … }` of the engine's own shape, named in `changeKinds` and checked by the engine: a neutral union of account changes would be MySQL's or PostgreSQL's model with the other's forced into it. |
| `ActivityPort.locks`, `StatusPort.databases`, `statements`, `statementOrders`; `ResultTable` | Tables an engine can show without a neutral model of their columns. |
| `ReplicationReader.report` → `ReplicationReport` | The read side of replication is a state and some tables (senders, slots, receiver, publications, subscriptions); it was only reachable through engine-specific pages. |
| `DdlPort.script` takes `DdlChange` (with `options`), `apply`; `ObjectKindSpec.createOptions`, `dropOptions` | CASCADE on a drop, a template on a database: values of the action, not properties of the object. `apply` exists because some statements cannot run in a transaction (CREATE DATABASE) and the engine knows which. |
| `NativeDumpPort.importOptions`, `bulkFormats`, `bulkExport`, `bulkImport`; `signal` on export and import; `ImportOptions.onProgress`; `line` on an error item | COPY in both directions is the engine's own format with the engine's own options; an import over HTTP has to report where it is and be stoppable. |

From the document-engine spike ([20](20-document-engine-spike.md); the numbers are its findings), the changes that are additive for the SQL engines:

| Change | Reason |
|---|---|
| `QueryLanguagePort` and the feature key `queryLanguage`; `SqlLanguagePort` extends it (I1) | The console needs `split`, `classify`, `rewrite`, `compileFilter` and the optional `format` and `lint` of any language; quoting, `qualify` and `editableSource` are SQL. `engine.feature('queryLanguage')` answers the SQL port of an engine that has one, so the SQL engines register nothing new. `language` names the `QueryLanguage.id` and is optional (absent: the descriptor's first). |
| Capability `query.native`; `query.format` and `query.lint` are served by `queryLanguage` (I2) | "Has a console" was spelled `query.sql`. `query.sql` keeps its meaning (the language is SQL); the SQL engines declare both, and the console tab follows `query.native`. `structure.definitions` is now in the capability-to-port map as well. |
| `EngineDescriptor.quoteIdentifier` optional (I3) | A language without quoted identifiers has no answer. Callers outside the SQL engines use the SQL language port. |
| `EngineDescriptor.recordIdentity?: 'key' \| 'intrinsic'`, `KeyDescription.system?` (I6) | Whether a record's identity is its key values or its own, and which key is the engine's rather than a declaration. Absent means `'key'`, which is what both SQL engines do. |
| `ContainerDescription.closed?` (I9) | A container that takes any field cannot refuse an unknown one. Absent: closed when `provenance` is `declared`. |
| `ColumnMeta.source.path?` (I5) | A column of a flattened document comes from a path. `field` stays the top-level name, so every reader of it is unchanged; the spike asked for `field` itself to become a path, which would have changed the web grid and both engines for no gain to them. |
| `RecordData.absent?` (I7) | In a tabular page a missing field and a null are the same cell; written back whole, the record would gain nulls. Same pattern as `truncated`. |
| Error kind `invalid-value` (I13) | A value that cannot be one of its type is the input's fault, not a rule of the schema. Status 400. PostgreSQL's class 22 (data exception) is mapped to it; it was `other`. |
| `Catalog.resolveContainer?` (W1) | A page address does not carry the container's kind. Without the member the server asks `exists` per kind. |
| Comments: `FilterTest` value typing, `StatementInfo.type` (I8, I15) | Rules the contract did not state. |

In the HTTP API (same findings): the container routes are registered at both namespace depths (S1), `GET :ns/containers/:name` resolves a name to its container (W1), and a console result has `documents` beside `rows` (S2).

**Revision 3** (after the SQL Server spike; `Bn` are its requests, `Kn` its additions to the conformance kit, `In` and `Wn` the document spike's findings of [20](20-document-engine-spike.md) that a change also serves). Every member is optional or defaulted, so the MySQL and PostgreSQL engines changed only where the table says so.

| Change | Reason | Engines, server, web |
|---|---|---|
| `EngineError.line` (B1) | T-SQL reports a line within the batch and no offset; PostgreSQL's `position` and MySQL's "near … at line n" are other forms of the same fact. 1-based, within the unit that ran. The console result carries `scriptLine` (the line within the whole script: the unit's first line plus `line`), and the error envelope has `line`. | `engineError()` defaults it to null. MySQL fills it from the "at line n" of a message. Server: `execute.ts`, `http.ts`. Web: `errorMarks` marks the line when there is no offset. |
| `SplitStatement` is a unit of execution, with `repeat`; `StatementInfo.single` (B2, I1) | A T-SQL script is cut into batches, each of several statements, and `GO 5` runs one five times; a document shell line is a unit too. `split` returns what is sent to the server in one piece; `classify` describes the unit, and `single: false` says the facts are about several statements (the console then does not page or mark the result editable). `repeat` is honoured by the server's script runner (at most 1000 runs; each run is a result with `run`). | None: one statement is one unit for both SQL engines. Server: `execute.ts`; contracts: `EngineStatementResult.run`, `single`. |
| `FilterRaw` comment (B3) | The engine wraps the text in parentheses and the server's parser is the check; said nowhere. | Comment. |
| `EDITOR_LANGUAGES` gains `sql-mssql`; the list is the vocabulary of the web editor (B4, W5) | A descriptor could not name a T-SQL editor. The web app's own copy of the list is gone: it reads the constant, so a language is added in one place and the editor that lacks its dialect falls back to plain text. | Web: `lib/engine/language.ts`, `features/sql/editor/dialects/mssql.ts`. |
| `BrowsePage.unstableOrder` (B5, I6) | A page of a keyless container without a sort has no order the engine can repeat (`OFFSET` needs an `ORDER BY`, and `ORDER BY (SELECT NULL)` promises nothing); the client should say so rather than page silently. | MySQL and PostgreSQL set it when the request has no sort and the container no key. |
| `connectionSettings` comment (B6) | A server-wide page of an engine whose connections are per database uses the database the settings name. Fits; written down. | Comment. |
| `Connector.cancel` comment (B7) | TDS cancels on the same connection (an attention); the comment said "another connection". | Comment. |
| `ColumnMeta.source` comment (B8, I5) | Null when the protocol does not carry a column's origin. | Comment. |
| `IdentityKind` with `'on-request'`; `InsertChange.explicitIdentity`; capability `edit.explicitIdentity` (B9, I13, I17) | An IDENTITY column refuses a value unless the insert asks (`SET IDENTITY_INSERT`): neither `always` nor `by-default`. A value given without the flag is `invalid-value`, the same answer as any value a field cannot take. `changeSetRequires` asks for the capability. | None declare it. |
| `RelationDescription.deferrable` comment (B10) | null is "checked with each statement", whether declared so or because the engine has no deferred checks. | Comment. |
| `RecordData.version`, `UpdateChange.version`, `DeleteChange.version`; capability `edit.version` (B11) | A container that keeps a version of each record (`rowversion`, a document's revision) can refuse a change made on a version that is gone, instead of the last writer winning. Opaque text. A change whose version no longer matches fails with `conflict`. | None declare it. The web grid does not send it yet (see below). |
| Alias types (B12, I20) | Fit since revision 1 (`describe` takes a session and a scope). The kit now checks it (K3). | PostgreSQL: the catalogue reloads its type map when a column has a type it has not seen (a domain made after the map was read was `opaque`). |
| `TreeNode.target`; capability `objects.synonym` (B13) | A synonym is a name for another object: a client that opens the node opens its target. Routines and triggers were already kinds an engine may list (`objects.routine`, `objects.trigger`); a trigger of a database is listed under the database. | None. |
| `NativeQuery.params` is `Cell[]` (B14) | Text only, a binary value had no form. A text, null or binary cell; any other is `invalid-value`. | PostgreSQL: `textParams` sends bytes as `\x…`. Contracts: the schema of a preview takes cells. Web: `previewText`. |

Conformance kit:

| Addition | What it checks |
|---|---|
| K1: container `echoes` (`a`, `A`, `a ` without a key) | An edit or delete of a keyless record changes exactly that record, not one that compares equal under a collation or with trailing spaces ignored. |
| K2: container `glyphs` | `truncate` cuts between characters: a value with characters outside the BMP at the cut is never half a surrogate pair. |
| K3: `TypedField.userType` | A field of a user-defined type over a listed one has the representation of the type it is made of, in the catalogue and in a page. |
| K4 | Every type with the `float` representation has a sample that six significant digits cannot print. MySQL prints FLOAT that way; its sample says what is stored. |
| `LoadedFixture.numbered`, `versioned`; `native.failsOnLine`, `native.echo` | The containers and statements for B9, B11, B1 and B14; an engine without the capability must not offer them. |
| Node shape, `unstableOrder`, identity kinds | The listing, paging and insert-form checks assert the new members where present. |

**Revision 3, the console and the grid on it** (the SQL Server query page and edit grid; every member is optional, and the MySQL and PostgreSQL engines changed nowhere):

| Change | Reason | Server, web |
|---|---|---|
| Capability `query.messages` | A unit of a script can yield several results and messages whose order matters: a T-SQL batch returns result sets, row counts, what it printed, and failures after which it goes on. An engine that declares it gets every result and an ordered list of messages in the console's answer; one that does not keeps the last result and `notices`, as before. | `apps/server/src/engines/collect.ts` reads the engine's stream either way (`ResultCollector`). SQL Server declares it. |
| A `notice` item of level `error`, with `line` and `label` | A failure of a unit that may go on is said where the server said it; the unit's first error is still the `error` item that ends the stream, so a reader that knows nothing of the level loses nothing. `label` is the heading the engine's own tools print (`Msg 208, Level 16, State 1, Line 3`), shown as it is. | The transfer and bulk routes pass it on as a warning. |
| `EngineStatementResult.earlier`, `resultsDropped`, `messages` (`EngineResultSet`, `EngineMessage`) | The answer of a unit with several results: `columns`/`rows` stay the last one (paged, sorted and edited as ever when the unit is one query), `earlier` holds those before it, read-only, each under the request's `limit`; at most a hundred results are carried and the rest counted. `messages` is what the server said in its order: `info`, `warning`, `error` (with `line` in the unit and `scriptLine` in the script), `affected` (a count), `result` (where a result came). | Web: `ResultPanel` shows such a unit as two views, Results and Messages (`ResultMessages.tsx`); `errorMarks` marks every failure that names a line. |
| A line the server names survives a row limit | `line` was dropped whenever the statement had been sent with a limit. It is kept when the text that ran and the text as written are the same up to that line (`sameLines`): SQL Server's limit is added after the query's last word, on a line of its own. | `execute.ts`. |
| The grid sends `RecordData.version` back | An update or a delete of a record that has a version carries it (`buildChanges` with `versions`), so the engine refuses the change when the record is no longer that version (kind `conflict`). The row then says that someone else changed it and offers to read the rows again or to save the typed values anyway (the same change without the version). A cell saved at once (`SaveCellsAtOnce` off) meets the conflict when it is committed: the typed value stays in its cell, reading the rows again gives up the rows of the conflict only, and saving anyway sends that row's update alone. The version is opaque text to the client: a `rowversion` and a document's revision are the same to it. A record without a version is changed as before. | Web: `RecordGrid`, `records.ts` (`isVersionConflict`). |
| The insert form sets an identity on request | A field whose identity is `'on-request'` starts as "numbered by the server". With `edit.explicitIdentity` a tick lets a value be typed, and the insert is sent with `explicitIdentity` (`insertChange`). Without the capability the field is not offered. | Web: `InsertPage`. |
| `EditorDialect.extensions`, `qualifiedNames`; `SqlEditorHandle.goToLine` | A dialect can show more than its words (T-SQL: a rule under every `GO` line) and ask for completion of `namespace.object`; a message of a run can select its line in the editor. | Web: `features/sql/editor`. |

**Revision 4** (the SQLite core: an engine whose server is a set of files the application's own process opens). Every member is optional or an addition to a list; what changed in the other engines is in the last column.

| Change | Reason | MySQL, PostgreSQL, SQL Server; server and web |
|---|---|---|
| `EngineDescriptor.authentication?: 'credentials' \| 'none'` | An engine can have no accounts. With `'none'`, `Credentials` are not read, a sign-in form asks for none, and who may use the server is the application's decision alone (sign-on and access rules). `rootAccounts` must be empty for such an engine (`descriptorIssues`). Absent means `'credentials'`. | None: the three engines have accounts and say nothing. The pages that sign in read it when SQLite is registered (next phase). |
| `defaultPort` 0 | "Not reached over a network." It was already a valid port number for the check; it now has a meaning. | None. |
| `SettingSpec` of type `'list'` (`item`: the settings of each record) | A server's settings can hold a list of records: the files and directories a SQLite server offers. One level only: an item is not a list. | None; `packages/config` reads engine settings by name and gains the SQLite keys with the registration. |
| Error kind `busy` | See [Errors](#errors). SQLite's `SQLITE_BUSY` and `SQLITE_LOCKED` are the plain case, and the same thing existed in every engine under two other kinds. | A lock wait that ran out is `busy` everywhere: MySQL 1205 (was `timeout`) and 3572 `ER_LOCK_NOWAIT` (was `other`), PostgreSQL `55P03` (was `conflict`), SQL Server 1222 (was `timeout`). Deadlocks stay `conflict`: the server chose a victim and the transaction is gone. `apps/server/src/engines/http.ts` answers 503. |
| `TypeInfo.valueTags` (I8) | A field can hold values of more kinds than its type says: any SQLite column that is not in a STRICT table takes any storage class. A value of another kind than the type's own is a `TaggedCell` (`{ t: 'text', v: 'abc' }` in an INTEGER column), read and written; `valueTags` lists the tags a field of the type can hold and take. Plain text stays what it was everywhere: the value as the type itself would read it. | None. The grid already draws a tagged cell with its tag (`lib/engine/grid.ts`). |
| `EDITOR_LANGUAGES` gains `sql-sqlite` | The editor pack of SQLite's SQL. | Web: `features/sql/editor/dialects/sqlite.ts` (CodeMirror's SQLite dialect, names in double quotes, statements cut by `packages/sqlite-sql`), loaded on demand like the others. |
| `ConformanceTarget.wrongCredentials` is optional | Absent exactly when `authentication` is `'none'`: the probe test then checks that whatever is given as credentials is not read, instead of that wrong ones are refused. | The three engines' targets are unchanged. |
| `OpenRequest.person` (`Person`: `user`, `email?`, `groups`; added with the SQLite access rules) | Who a login stands for, given to an engine whose descriptor says `authentication: 'none'`: such an engine has no account to ask and decides itself what the person may open and change. The registry builds it from the login (`Credentials.user`, and the e-mail address and groups a sign-on vouched for, `Credentials.person`); an engine without accounts opens nothing for a request without it. | None: engines with accounts get no `person` and keep checking the login themselves. |
| `NodeFacts.native` (added with the SQLite pages) | The engine's own facts of a node that no member says: a SQLite file's page size, journal mode, `user_version`, whether it can be written. A database or schema whose scope (`Catalog.summary`) carries any gets an **Info** tab (`info` in `EngineScope.tabs`) that shows them under their names, as the Structure page shows `ContainerDescription.native`. | None: PostgreSQL's summary sends none, so its pages have no Info tab. |
| `EngineDescriptor.cancel?: 'statement' \| 'session'` (added with the SQLite query page) | What stopping a statement can cost. `'session'`: the engine may have to end the session to stop it, with its open transaction and everything of the session (temporary tables, attached databases, settings). The scope says it to the pages as `cancelEndsSession`, and the query page says it beside Stop while a statement runs, asks first when a transaction is open, and says afterwards that the session was reset (`sessionLostBy: 'cancel'` in the answer of the run, whose rest is not run). Absent means `'statement'`. | None: the three engines stop a statement and keep the session. |
| `ColumnMeta.valueKinds?`, `InsertFormField.valueKinds?` (`ValueKinds`: `tags`, `bytes?`) | Whether *this* field takes a value of another kind than its type's own, which `TypeInfo.valueTags` cannot say: an `INTEGER` column of a STRICT table takes integers only, the same type elsewhere takes anything. Where it is present the grid's editor and the insert form have a **Store as** choice (automatic, each tag, and the bytes kind typed as hexadecimal digits); where it is absent a tagged value is shown and not typed. | None: no other engine sends it, and the editors are what they were. |
| `ApplyResult.results[].stale?: true` | With a `conflict`: the change matched no record, because the record was changed or removed after it was read. The grid shows it as the row someone else changed (the message and the reload SQL Server's version check has), without the offer to save anyway: there is no record left to write over under that identity. | None: a refusal of the other engines is shown under its row as before. |
| `GET …/completion?tab=` | The names an editor completes are read on the tab's own session when it is idle (`ConsoleSessions.borrow`), so what only that session sees is completed: its temporary tables and the databases it attached. Without a tab, or while the tab runs a statement, a pooled session answers as before. | None in what is answered for the other engines; their temporary objects are now completed too where the catalogue lists them. |

Turned down while building it: a per-container `recordIdentity`. A SQLite record is addressed by its rowid or by its key depending on the table, and the suite's key tests assume an identity that changes with the key. The engine keeps that promise instead of asking for a way out of it ([notes](#sqlite-engine-notes), *Record identity*).

**Revision 5** (1.4.0: the configuration store of servers that are not MySQL, [doc 22](22-configuration-store.md); the shared shell, foreign keys in data and the browse grid on the engine-neutral pages; the tools of the PostgreSQL pages; the agent API on every engine). Every member is optional, and no engine's existing answers changed.

| Change | Reason | In the engines, server, web |
|---|---|---|
| `QueryLanguagePort.changes?(statement, session): Promise<StatementChange[]>`; `StatementChange {container, effect ('structure' \| 'data'), operation}` | Tracking records the statements the application runs against a tracked table. For a statement typed on the query page, or planned by the `ddl` port, only the engine's language can say which containers it changes: the name may be unqualified (the search path decides), quoted, or an index whose table is meant. Asked before the statement runs, so a dropped table can still be named; empty rather than an error. | PostgreSQL implements it (`pg-sql/src/changes.ts`, names resolved by the server). MySQL has phpMyAdmin's tracker; SQL Server and SQLite do not implement it, and their Tracking page says that only changes of rows are recorded. Server: `engines/tracking.ts`. |
| Conformance: `ConformanceTarget.native.changing?(items)` | Samples of statements that change the suite's `items` container, with the effect each has; the suite checks `changes` names that container, and nothing for a statement that reads. Skipped where the language has no `changes`. | PostgreSQL's target declares them. |
| `FilterText` (`{ text, fields }`), `filter.text`, `filterHasText` | The box that looks up the values a reference can take (phpMyAdmin's "browse foreign values") searches the key and the fields that describe a record by what a person types. No operator of the type catalogue does that for a key that is a number, a date or several fields of different types, and a `raw` condition is the user's own text, which a control must never write. A node of the filter tree, so it combines with every other condition and with `count`; the engine writes it (the value as its text, letters folded, nothing in the text a pattern). | All four SQL engines: PostgreSQL `::text ILIKE` with the pattern escaped, MySQL `LOWER(CONVERT(… USING utf8mb4)) LIKE … ESCAPE`, SQL Server `CHARINDEX` over the text form the grid shows, SQLite `instr(lower(CAST(… AS TEXT)), …)`. |
| `EngineDescriptor.searchKinds?`, `searchKindsOf(descriptor, capabilities)`, `ServerScope.neutral.searchKinds` | The object search listed sequences, functions and types on every engine, also where a search cannot find them (SQLite has none of the three). Which kinds a search takes is a fact of the engine, and which of them a connection has is a fact of its capabilities (`objects.sequence`, `objects.routine`, …): the scope sends the list and the form draws nothing else. | PostgreSQL: sequence, function, procedure, type. SQL Server: procedure, function, trigger, synonym, type. MySQL: function, procedure, event. SQLite: none. |
| Conformance kit: a key of two fields and a reference to it (`pairs`, `pair_notes`), `LoadedFixture.outside` (a reference from another namespace), "finds the record a reference names by equality on the fields of its target", "searches the kinds its descriptor names and no others", "looks for a text in several fields at once" | A foreign-key value links to the record it names: that needs `RelationDescription.fields` and `targetFields` paired position by position, the target addressed in full when it is in another schema, and `eq` declared by every type a reference can be made of. All three were true of the engines and promised nowhere. `FixtureReference` became `{ fields, container, targetFields }`. | The loaders of the four engines; PostgreSQL and SQL Server also make the `outside` container in a second schema. |
| `DdlPort.copyOptions?`, `copyScript?`, `copy?`, `copyByDump?`; `ObjectCopy {source, target, content, options?}`; capability `structure.duplicate` | Copying a table (structure, data or both, into another namespace or database) and a database is a statement of the engine's DDL: PostgreSQL copies a database by `CREATE DATABASE … TEMPLATE` when nothing else uses the source, otherwise through its dump (`copyByDump` names the dump options). The script is shown before it runs. | PostgreSQL. Not `structure.copy`: a revision test keeps "copy" out of capability names. |
| `StatusPort.charts?`, `advise?`; `StatusChart`, `StatusSeries`, `AdvisorFinding`; capability `status.advisor` | The live monitor draws the series an engine names from the status snapshot it already returns (values, rates, ratios), and the advisor's findings are the engine's own rules over that snapshot, each with its justification and recommendation. | PostgreSQL: nine charts from `pg_stat_*`, fifteen rules ([advisor rules](../reference/postgresql-advisor.md)). |
| `DataPort.replacePreview?`, `replaceText?`; `TextReplace`; capability `edit.findReplace` | Find and Replace changes one field of every record that matches, literally or by a regular expression; the preview lists the changes before any is made. | PostgreSQL (`regexp_replace`, `\\1` back references). |
| `NormalizationPort {primaryKey, partialDependencies, script, apply}`, `NormalizationStep`, `FieldDependency`; capability `structure.normalize` | The 1NF/2NF/3NF wizard: the dependencies come from the data, each step is a script shown first and run all or nothing. | PostgreSQL. |
| `ExecuteOptions.readOnly`, capability `query.readOnly` | "Run this, and it must not change anything" is a promise only the server can keep: a list of statement types kept by the application is a guess about a language it does not parse (a function that writes, a `WITH` clause that deletes, a procedure). The engine runs the statement the way its server has for it and leaves nothing behind: no open transaction, no setting the statement made. A refused change is an `error` item of kind `permission`. The text is one statement; with more than one, inside a transaction, with `unbuffered`, and without the capability the session yields one `error` item and runs nothing, so a statement asked to be read-only is never run in any other way, whatever the engine. | **PostgreSQL**: `BEGIN TRANSACTION READ ONLY`, a savepoint, the statement by the extended protocol (one statement by the server's own rule), `ROLLBACK`. The savepoint is what makes `SET TRANSACTION READ WRITE` fail: at the top level the server takes it until the first query has run. `25006` is now kind `permission` (was `other`). **SQLite**: `PRAGMA query_only` around the statement; a PRAGMA that sets a value, `ATTACH`, `DETACH` and `VACUUM` are refused by what they are, because `query_only` does not cover them (the journal mode is written to the file regardless). **SQL Server**: no capability. It has no read-only transaction and no setting a batch could not undo. **MySQL**: no capability. `START TRANSACTION READ ONLY` ends at the first statement that commits implicitly, which then runs (`CREATE TABLE` does, on 8.4), and the session's read-only mode is a setting the statement can change back. Both refuse the option. Server: `agent/neutral.ts` is the caller. |
| Conformance: `native.removeTags`, `native.readThenRemove?` | Four tests. With the capability: a read-only statement reads and leaves the session idle; a change is refused as `permission` and the records are all there; a text of two statements runs neither. Without it: the option is refused for a reading statement as for a changing one, and nothing ran. | Every engine's target gives `removeTags`; PostgreSQL and SQLite give `readThenRemove`. |

Nothing was added for the links themselves: `ContainerDescription.relations`, `ColumnMeta.source` and `BrowseRequest.projection` already carry what the grid, the insert form and the search form need.

**Revision 6** (1.5.0: SQL Server and SQLite to stable). Every member is optional, and no engine's existing answers changed.

| Change | Reason | In the engines, server, web |
|---|---|---|
| Capability `export.file` (port `nativeDump`); `NativeDumpPort.exportFile?(session, out, signal?)`, `NativeDumpPort.fileType?: {extension, mimeType}`; contracts: `EngineExportRequest` kind `'file'`, `EngineTransferOptions.file` | An engine whose database is a file can hand over a consistent copy of that file, which opens as it is: a better backup than a dump. The copy is the engine's own (SQLite: `VACUUM main INTO` a file in a fresh temporary directory, streamed, the directory removed in every case), never a path read by the server. `exportFile` is present exactly when the capability is; the kit checks both, that bytes come back and that no transaction is left open. | SQLite. Server: `engine-transfer.ts` (`ctx.need('export.file')`, the file name extension and media type from `fileType`, compression as for a dump). Web: the export page's **Database file** at the level of a database. |
| `SettingsPort.level?: 'server' \| 'database'` | Settings of SQLite are PRAGMAs of one database file, not of a server: absent or `'server'`, the Configuration tab is the server's as before; `'database'`, it is a tab of each database and the port is asked on that database's session (no scope pills, no reset). The kit checks the rows are plain, named once, and say whether they can be changed. | SQLite answers `'database'`. PostgreSQL's port type is `Required<Omit<SettingsPort, 'level'>>`. Server: `adminTabs` places the tab by the level. |
| Conformance: `describe('transfer')`, `describe('settings')` | A dump names the kit's `items` container; a bulk export is not empty; a file copy is bytes with no transaction left. | Every engine with the port. |
| Capability `structure.empty` (port `ddl`); `DdlPort.emptyScript?(session, container)`, `empty?(session, container)` | Emptying a table is its own operation in phpMyAdmin (Operations, "Delete data or table") and its own right: it removes every record and leaves the structure. It is not a change of the `ddl` port's properties (nothing of the object changes) and not a change set of the data port (no record is named), so neither port could say it. The statement is the engine's: `DELETE FROM` where there is no `TRUNCATE`. Both members or neither; the script is shown before it runs. | SQLite: `DELETE FROM "schema"."table"`, refused for views and virtual tables, and by the table's own references. Server: `POST [db]objects/empty/preview` and `objects/empty` (`routes/engine-empty.ts`), tracked like the other statements of the port. Web: the Operations page of a table asks, shows the statement and runs it. |
| `DdlPort.copiesBetweenDatabases?: boolean` (SQL Server and SQLite) | Where a connection reaches one database, the server made every copy into another database through the dump (`copyByDump`), under the same schema and name. An engine that can reach the other database itself makes the copy in one transaction and under any name, and has no use for a dump port to do it. The flag says the engine's `copy` takes a target in another database; without it nothing changes. | SQLite: the other file is attached for the copy, by its name in the server's rules and only when the person may change it (below). Server: `planOf` in `routes/engine-copy.ts` hands such a copy to the engine. PostgreSQL does not set it and copies through its dump as before. |
| `DefinitionPartsSpec.blank`: a part a variant's blank does not have is a part the engine has no word for | The forms of constraints and index keys offered `INCLUDE`, `NULLS NOT DISTINCT`, `NO INHERIT`, `MATCH FULL`, `NOT VALID` and where NULLs sort on every engine. Which of them a dialect has is the engine's knowledge; the blank parts already list what a new definition is made of, so their absence there is the statement that the form has no such field. No new member. | SQLite's blanks have none of them, and no `nulls` choices. Web: `designer/builders/DefinitionBuilder.tsx` shows a field when its part is present. PostgreSQL's blanks have every part, so its forms are unchanged. |
| Conformance kit: `LoadedFixture.otherDatabase?`; "says which members empty a container, both or neither", "empties a container and leaves its structure", "copies between databases only where it says so", "copies a container into another database" | The new members are tested where an engine has them and their absence where it says it has not. The copy into another database needs a second database of the fixture, which a target gives when its engine sets the flag. | SQLite's target gives `otherDatabase` (a second file). The other targets skip what they do not declare. |
| `ObjectKindSpec.actions` as the server answers them (`GET [db]objects/kinds`, `TreeNode.actions`): only the actions the connection has the capability for (`structure.create` for create, `structure.alter` for alter and drop, `structure.rename` for rename); `EngineScope.caps` | The capabilities a page decided on were the server connection's. A database can be open with fewer rights than the server offers: a SQLite file the person may read and not change. The forms must not be offered there, and the server already refused them. Nothing of the engine interface changes: `capabilities(session)` always was per connection; the application now sends what the connection of the *database* has, and filters the form actions by it. | Server: `formKinds` in `engines/http.ts`; `scopeOf` in `routes/engine.ts`. Web: `useDatabaseCaps` (`features/engine/admin/tabs.ts`) on the structure, operations, search and object pages. For PostgreSQL, SQL Server and MySQL the two sets are the same. |
| `QueryLanguagePort.changes` on SQLite | Revision 5 left SQLite without it, so its Tracking page recorded changes of rows only. | SQLite: `engine-sqlite/src/server/changes.ts` reads the statement with the lexer of `sqlite-sql` and names the table as the catalogue has it, also through an index or a trigger, in the schema SQLite would find it in (temporary tables first). |
| Capability `edit.findReplaceRegex`; `DataPort.replacePreview`/`replaceText` refuse `regex` without it | Find and Replace by a regular expression was part of `edit.findReplace`, which SQL Server can only promise from 2025 on (`REGEXP_REPLACE`); before that it finds and replaces a text as it is written. A capability of its own says which of the two a connection can do, so that the form does not offer what the server refuses. | PostgreSQL declares it on every version; SQL Server from major version 17. The `replace` routes ask for it when the request has `regex`; the form shows the tick box only with it. Conformance: with the capability a regular expression with a back reference is previewed and replaced; without it the request is refused and nothing changes; the capability implies `edit.findReplace`. |
| `DdlPort.copy`: a refusal with SQLSTATE `0A000` means "not by a statement" | An engine with no statement that copies a database (SQL Server) refuses the copy of one; the route then falls back to `copyByDump` where the port has it, as it already did for `busy`. Without the rule the engine would have to guess what the route does next. | SQL Server refuses the copy of a database this way; the copy by dump is the `nativeDump` work of the same release. |
| `DefinitionPartsSpec`: a field of the parts that the engine leaves out is not asked for; a `clustered` choice of a key or an index | The constraint and index builders showed PostgreSQL's words to every engine (DEFERRABLE, MATCH FULL, NOT VALID, NULLS NOT DISTINCT, NO INHERIT, the order of NULLs). SQL Server has none of them and has one PostgreSQL lacks: whether the key or the index is the clustered one. | The builders draw a row only for a field the parts carry, and the NULLs order only where the spec gives its choices. PostgreSQL's parts are unchanged. |
| `NativeQuery.step` given by a second engine | Not a change of the interface: SQL Server has no planner of changes, so its `ddl` port classes each statement by what it is (`destructive`, `non-transactional`, `rewrite`, `long-lock`, `scan`, `metadata`). The page then holds a change that loses data until it is acknowledged, as for PostgreSQL. | `packages/engine-mssql/src/server/ddl/common.ts` (`planned`). |
| `ACCOUNT_ATTRIBUTES`, `AccountAttribute`, `ROLE_MODEL_ATTRIBUTES`, `isAccountAttribute`; `AccountsPort.attributes?` | The account pages drew PostgreSQL's role model (replication, bypass RLS, connection limit, valid until, comment) for every engine. A SQL Server login has none of these and has a password policy, password expiration and a default database. The engine names the attributes it has, from one shared list; the pages offer no field outside it. Without the list, the PostgreSQL model. | SQL Server names login, superuser (sysadmin), createDb (dbcreator), createRole (securityadmin), password, memberOf, checkPolicy, checkExpiration, defaultDatabase. Server: `attributes` in `GET accounts`. Web: `hasAttribute`, `roleChange(…, attributes)`. |
| `AccountsPort.grantees?(s)` | Who a privilege can be granted to is not always the account list: on SQL Server a grant in a database goes to its users and roles, not to logins. | SQL Server. Server: `GET [db]accounts/grantees`, and `grantees: true` in `GET accounts` where the engine has it. Web: the privilege forms ask for it only then; otherwise the accounts are the grantees. |
| `PrivilegeReport.deny?`, an entry's `denied` | SQL Server's DENY wins over every grant; showing it as held, or not at all, would be wrong. A report says the engine has DENY, and an entry marks a denied privilege. | SQL Server (`deny` action of the `privilege` change). Web: ✗ in the matrix. |
| `AccountsPort.changeOwnPassword?(s, password, current?)` | SQL Server asks a login without ALTER ANY LOGIN for its current password (`OLD_PASSWORD`). The server passes the password the session signed in with, so the person is not asked again. | Server: the own-password route. PostgreSQL and MySQL ignore it. |
| SQL Server change kinds `database-user`, `database-role`; `membership.database` | A login is mapped to a user per database, with database roles; these are SQL Server's own and named by `changeKinds` like any other kind. | SQL Server. |
| Conformance: "names its account attributes and grantees as plain data, and masks passwords in previews" | Attributes within the shared list, grantees unique strings, `changeKindsFor` within `changeKinds`, a create preview without the password, and a plain privileges report with a boolean `deny`. | Runs on every engine with `accounts` (MySQL, PostgreSQL, SQL Server; SQLite skips). |
| `EnginePrivilegesRequest.ref` may be empty (the server); `EngineAccountsResponse.serverPrivileges?` | The server-level permissions of SQL Server (and the global privileges of any engine whose accounts port has a target for the server) need a page; the generic privileges route took only objects of the tree. An empty `ref` asks the engine's `targetOf` for the server; `serverPrivileges` is true when it has one. MySQL keeps its own pages (its accounts port has no `targetOf` for the server). | SQL Server. Server: `GET accounts`, `POST privileges`. Web: User accounts › Server privileges (`/s/N/privileges/server`). |
| The `deny` action of the `privilege` change in the web grant form | Where `PrivilegeReport.deny` is true the grant form has a Deny column; `privilegeChanges(…, denied)` emits `deny`, and a grant or revoke of a denied privilege. No interface change. | Web, engine-neutral; only SQL Server reports `deny`. |
| `database-user` change `action: 'alter'` with `defaultSchema` | Changing a user's default schema from the page of its login. | SQL Server. Web: the database users of a login. |
| `JobsPort.model?: 'command' \| 'steps'`, `JobsPort.detail?(s, id)`, `JobsPort.notice?(s)`; types `JobDetail`, `JobStep`, `JobScheduleInfo`, `JobScheduleSpec` | pg_cron has one command on one schedule; a SQL Server Agent job is named steps run in order and any number of schedules, and the Agent may be off. `model: 'steps'` says the pages edit steps and schedules (change kinds `create-job`, `alter-job`, `delete-job`, `start-job`, `add-step`, `alter-step`, `delete-step`, `add-schedule`, `alter-schedule`, `delete-schedule`); `detail` reads one job; `notice` is a sentence the jobs page shows (the Agent is not running; Express has none). Without `model`, `command`: PostgreSQL unchanged. | SQL Server (`msdb` procedures). Server: `model` and `notice` in `GET jobs`, `GET jobs/one?id=`; job ids may be UUIDs in `jobs/runs`. Web: the jobs page for each model. |
| Conformance: "lists its jobs and their runs as plain data, with the model its pages edit" | `model` within the two, `detail` present for `steps`, `list`/`runs`/`detail` plain data, `notice` a string or null. | Runs on every engine with `jobs` (PostgreSQL with pg_cron, SQL Server). |
| `LoginProvisioner` on SQL Server; capability `signon.provision` with ALTER ANY LOGIN | Sign-on makes logins as on MySQL and PostgreSQL. No interface change. | `engine-mssql/src/server/admin/provision.ts`; server `mssqlProvisioning()`. |
| `formReader(refuse, {trim?})` (`text`, `need`, `yes`, `items`), `listOf`, `FormValues` in `options.ts` | The `ddl` ports of SQL Server and SQLite each had the same readers of a form's values; a helper shared by engines lives in its owner, and each engine binds it to its own refusal (as `optionReader`). | SQL Server and SQLite. No engine's answers changed. |
| `structure.empty` on PostgreSQL and SQL Server | Both have `TRUNCATE TABLE`. It keeps the container as it is, and the server refuses it for a table a foreign key refers to, which is the rule of `empty`. | PostgreSQL: the identity and serial sequences go on. SQL Server: the identity restarts from its seed, as its TRUNCATE does. |
| `DdlPort.copyByDump` on SQL Server; the copy routes fall back to the dump on a `0A000` refusal of `copyScript` too | A database of SQL Server is copied by creating it and loading the export of the source. The preview asked `copyScript`, which refuses a database the same way `copy` does, so the preview showed an error where the copy would have worked. | Server: `routes/engine-copy.ts` treats the preview as the copy. SQL Server: `copyOptions` of a database is empty. |
| Conformance: a bulk export read back into a copy of the container; after a copy into another database, the source's session reaches what a new session of its database reaches | The bulk paths were tested one way each. The second check said "reaches no other database", which is true of SQLite's attached file and not of SQL Server, where any database of the server is named by its three-part name. | SQL Server's target gives `otherDatabase`. |
| `NativeDumpPort.exportGlobals` on SQL Server; capability `export.globals` | The logins, server roles and server permissions are what belongs to the server and to no database, as PostgreSQL's roles and tablespaces are. No interface change; the file name of the script is now `<server>-globals.sql` for every engine. | `engine-mssql/src/server/globals.ts`. |
| `edit.findReplaceRegex` on SQLite | SQLite's replace has regular expressions of the engine's own (`bma_regexp_replace`), so it declares the capability wherever it declares `edit.findReplace`. | SQLite. |

The SQLite `nativeDump` (script and CSV) and `maintenance` ports use the interface as it was: a script import is one transaction unless the person asks otherwise, and a maintenance operation that writes is not offered on a read-only file.

Engines that implement existing ports for the first time in this revision, without a change to the interface: SQLite has `DdlPort` (tables, constraints, indexes, views, triggers; `relationChange`, `relationRules`, `takeApart`, `putTogether`, `copy`), `NormalizationPort`, and `DataPort.replacePreview`/`replaceText` ([notes](#sqlite-engine-notes), *Forms and the table rebuild*).

SQL Server implements with this revision: `ddl` (twelve kinds: database, schema, table, view, procedure, function, trigger, index, constraint, sequence, synonym, type; `relationChange`, `relationRules`, `copyOptions`/`copyScript`/`copy`, `facts`, `statement`, `dependencies`, `takeApart`/`putTogether`), `normalization`, `DataPort.replacePreview`/`replaceText`, `QueryLanguagePort.changes`, and the object kind `sequence` in the catalogue and the search. Its capabilities gained `structure.create`, `structure.alter`, `structure.rename`, `structure.comments`, `structure.duplicate`, `structure.normalize`, `ddl.preview`, `objects.sequence`, `edit.findReplace` and, from SQL Server 2025, `edit.findReplaceRegex`. `BrowsePage.unstableOrder`, which the interface already had, is now shown: the Browse page says so above the rows of a container that is read without a key and without a chosen order.

SQL Server administration in this revision: the SQL Server activity, settings, status, maintenance and explain ports use the existing interfaces unchanged; `ExplainPort` returns the `tree` format, so the agent API's explain is on for SQL Server through the `query.explain` capability.

**Revision 7** (2.0.0: single sign-on with Microsoft Entra ID, whose user principal names are often longer than a MySQL user name). The member is optional, and no engine's existing answers changed.

| Change | Reason | In the engines, server, web |
|---|---|---|
| `LoginProvisioner.loginName(identity, server?, opts?: { shorten })`, `SignonProvisioning.loginName(…, opts?)` | MySQL and MariaDB refuse a name longer than they store, which keeps a login named after the identity (grants made elsewhere name it). PostgreSQL and SQL Server shorten it. A deployment whose identities are e-mail addresses longer than 32 characters needs MySQL to shorten too, and that is the policy's choice, not the engine's: the policy asks with `shorten`, the engine says how. An engine that always shortens ignores it. | MySQL: the start of the name, `~` and eight hexadecimal digits of the SHA-256 of the whole name, as the other two. Server: `shortenNames` of the HMAC and legacy policies; a name the engine refuses is explained on the sign-on page and by the agent API (`invalid-name`) instead of reported as an outage. |

**Requested for a later revision:**

| Request | Why not in revision 2 |
|---|---|
| `EngineDescriptor.recordShapes`, `BrowseRequest.shape` (I4) | A second shape of every browse answer: the data port of each engine, the browse contract and the grid all read the page, and the conformance suite has to run the fixture per shape. Not additive in effect. |
| Conformance suite: `native.yields`, a documents fixture, `namespacesExplicit`, the unknown-field refusals conditional on `closed`, the key tests branching on `recordIdentity` (I9, I10, I11, I19, I6) | The members are there; the suite changes need a document engine to run against, and none is in the tree. |
| `ColumnMeta.source.field` as a path instead of a name (I5) | See `source.path` above: decide when the grid edits nested fields. |
| An `identifier` representation (I18), `TypeCatalog.literal` (W4) | Optional in the spike; no second user yet. (`TypeInfo.valueTags`, I8, came with revision 4.) |
| Engines out of process: where a bridge program is configured, an engine that is "not available" (S9) | Registry and configuration work with no engine to use it. |
| The statement log entry and the error envelope named after SQL (`{ sql }`, `sqlstate`) (S7, S8) | Renames across the contracts and the web app; cosmetic. |

Requested with revision 2 and not done:

| Request | State |
|---|---|
| `pg-ddl`: a snapshot inside the caller's transaction | Done (`SnapshotOptions.transaction`); the dump no longer opens a second snapshot. |
| `pg-ddl`: the statements of an object by section (pre-data, post-data) and a scope of several relations in one call | Open. |
| `pg-sql`: an incremental `splitScript` | Open. The loader of `pg-dump` has its own streaming reader; the console splits a whole script. |
| A neutral account-change union | Turned down; see `AccountsPort` above. |

### What the ports replace

| Today | Where | Becomes |
|---|---|---|
| `PoolManager.acquire` / `probe` / `killQuery`, `connectionOptions`, `postConnect` | `connection/pool-manager.ts` in `engine-mysql/src/server/` | `Connector.open` / `probe` / `cancel`, inside `engine-mysql` |
| `Conn.query` / `rows` / `value` / `execute`, `Conn.raw`, `selectDb` (83 calls), `threadId` | `connection/connection.ts` | `Session.execute` for generic code; the same helpers stay private to `engine-mysql`; `selectDb` becomes the scope of `open` |
| `streamRows`, `conn.raw.connection` in `export/dbi.ts` | `connection/stream.ts` | `ExecuteOptions.unbuffered` |
| `ControlConn`, `MetaConn` | `connection/control.ts`, `packages/metadata/src/conn.ts` | unchanged: the control link is the pmadb driver's own connection and exists only with `metadata.pmadb` |
| `DbCtx { conn, reader, dbi, … }`, `withDb` | `database/context.ts` | `EngineCtx { engine, session, ref, caps, … }`; MySQL page services receive a `MysqlCtx` that still carries `reader` and `dbi` |
| `TableReader`, `NavDbi` | `table/read.ts`, `navigation/dbi.ts` | internals of `engine-mysql`; `Catalog.describe` / `children` are the neutral view |
| `ExportDbi`, `TableInfo` | `packages/export/src/dbi.ts`, `tables.ts` | data writers read `Catalog.describe` and `DataPort.browse`/`Session.execute`; the SQL plugin stays on `ExportDbi` behind `nativeDump` |
| `ImportDbi`, `QueryRunner` | `packages/import/src/import.ts` | format parsers end in a `ChangeSet` plus a `ddl` script; the SQL and LOAD DATA plugins stay behind `nativeDump` and `import.bulk` |
| `Field`, `toField`, `toCell` | `connection/field-meta.ts`, `contracts/src/query.ts` | `ColumnMeta` with `native`; `Cell` extended |
| `where` / `whereSig`, `SignedSql` | `browse/grid.ts`, `contracts/src/grid.ts` | `RecordId`; signed statements that are not row addresses stay signed and server-issued |
| `parseAnalyze`, `splitSql`, `replaceClause`, `formatSql`, `lintQuery` | `packages/sql-lexer`, used by `query/pipeline.ts` | `SqlLanguagePort` of `engine-mysql` |
| `backquote`, `quoteString`, DDL and DML builders | `packages/sql-gen` | `SqlLanguagePort.quote*`, `DdlPort.script`, `DataPort.preview` of `engine-mysql` |
| `MysqlError`, `isMysqlError`, errno checks | `http/errors.ts` and 31 lines elsewhere | `Connector.normaliseError`, `EngineError.kind` |
| `MetadataDriver` (pmadb, local) | `packages/metadata/src/driver.ts` | unchanged and extended: the model for optional ports ([stored metadata](#stored-metadata)) |

## Contracts, paths and pages

**`ServerScope`** (`packages/contracts/src/server.ts`) gains `engine`, `flavor`, `namespaces`, `languages` and `caps: CapabilityKey[]`. `isMariaDb`, `versionInt` and `capabilities` stay, for the MySQL pages that read them.

**API paths.** MySQL paths do not change. An engine with a schema level adds one segment:

```
/api/servers/:s/databases/:db/tables/:t/…                       mysql (as today)
/api/servers/:s/databases/:db/schemas/:schema/tables/:t/…       postgresql
```

The routers for pages that several engines share are mounted under both prefixes; the handler does not read `:db` and `:t` itself but takes the `ObjectRef` that `withEngine` (the successor of `withDb`) built from the path and the engine's `namespaces`. A request whose shape does not match the server's engine is a 404. In the web app `dbPath` in `apps/web/src/lib/api.ts` is the one place API paths are built; it becomes `refPath(ref)`. Routers of MySQL-only pages are mounted only under the MySQL shape and are guarded by a capability check that answers 404.

**Web routes.** Existing routes stay (`/s/$server/db/$db/t/$table/…`; the UI parity suite and bookmarks depend on them). The schema level is `/s/$server/db/$db/schema/$schema/t/$table/…`. Route files are thin (the `web/route-size` rule), so a shared page gets a second route file that renders the same feature component. Feature components stop calling `useParams` for `db` and `table` and call `useObjectRef()`; `navHref` and `currentScope` in `features/navigation/links.ts` become the two functions that turn an `ObjectRef` into a URL and back.

**Tabs and pages.** `ServerTabKey`, `DbTabKey` and `TableTabKey` become strings. The engine declares, per level, the ordered tab keys it offers; the server filters them by capabilities and user-group settings as today and sends them in the scope payloads. `apps/web/src/features/shell/tabs.ts` is already a table from key to label, icon and path and becomes a registry that an engine's pages add to (`registerTab('sequences', …)`). The MySQL tab keys and their order are phpMyAdmin's and do not change. Shared keys (`browse`, `structure`, `sql`, `search`, `insert`, `export`, `import`, `operation`, `privileges`) open the same page for every engine; the page reads capabilities and the engine's data to decide what it shows.

**Query fields.** New and changed contracts name a statement `query: NativeQuery`, never `sql`. Existing `sql` fields of MySQL pages stay until the page is touched.

**Client-built statements.** The two dozen statements the web app assembles with backticks (`features/sql/logic.ts`, the drop and truncate confirmations, `queryGenerator.ts`) move behind `descriptor.quoteIdentifier` for templates shown in the editor, and behind server previews (`DdlPort.script`, `DataPort.preview`) for anything that is executed.

**The editor.** `CodeMirrorEditor.tsx` takes a `QueryLanguage` and loads the matching language pack (`@codemirror/lang-sql` has a `PostgreSQL` dialect). Linting and formatting go through the engine: the MySQL lint worker keeps running `packages/sql-lexer` in the browser; PostgreSQL lints on the server.

**Strings.** PostgreSQL pages add interface text that phpMyAdmin's catalogue does not have. Each new msgid carries an `// i18n-new:` annotation, as the knowledge graph's do, and is English until translated. New pages are registered as parity exceptions (`docs/reference/parity-exceptions.md`).

**As built for the first non-MySQL engine** (phases 2 and 3, `packages/contracts/src/engine.ts` and `apps/server/src/routes/engine.ts`; the routes are listed in [05 — API reference](./05-api-reference.md#engine-neutral-api-experimental)):

- *Two sets of pages, one selection point.* `ServerEngines.neutral(i)` answers the whole `Engine` of a server, or null for a MySQL-family server, whose pages stay the phpMyAdmin-ported services. The neutral router is mounted first below `/api/servers/:s` and passes a MySQL server's request on; a guard after it answers `404 UNSUPPORTED` for every MySQL page route on a neutral server. No handler compares an engine id.
- *A container is `<kind>s/:name`* below its namespace (`tables/`, `views/`, `matviews/`, `foreign-tables/`), the kind being one of the descriptor's `containers`. The kind in the path must be the object's: a table is not answered under `views/`. Objects that are not record containers are named by reference (`definition?ref=`).
- *The answers are the engine model.* The neutral contracts validate requests; the responses are `TreeNode`, `ContainerDescription`, `BrowsePage` and the others of `packages/engine-api`, which `packages/contracts` now depends on. Two things are wrapped: a record's `id` becomes a signed token, and a console result carries the statement's place in the script.
- *Record tokens.* The application signs the engine's `RecordId` for the login and the container and verifies it before the engine sees it, as the design asked ("opaque, signed by the application"). The token is `<40 hex of the HMAC>.<RecordId>`; the engine identity is not secret, only unforgeable.
- *Errors.* Two codes were added to the envelope: `ENGINE_ERROR` (an `EngineError`, with the HTTP status chosen by its `kind`) and `UNSUPPORTED` (with the missing `capability`). `MYSQL_ERROR` is unchanged.
- *`ServerScope.neutral`* (`label`, `containers`, `languages`, `ports`, `definitions`, `user`) is present only for a neutral server, and `ServerListEntry.engine` likewise: the payloads of a MySQL server are byte for byte what they were.
- *The console* runs a script statement by statement on one session. A tab's session is held by the application (`engines/console-sessions.ts`: one per login and tab, eight per login, ten idle minutes), outside the connector's pool. A statement that failed inside the limiting query with a syntax error is sent again as written, so that the message and the place are those of the user's text.
- *What is not there yet:* preferences, the home page, navigation settings, two-factor and the stored metadata for a neutral server; the query history of the console; export and import; DDL other than reading definitions. (The agent API has been served through the interface since revision 5.)

## Configuration

- **`Servers[i].engine`** (BetterMyAdmin only, default `'mysql'`): `'mysql'`, `'postgresql'`, `'mssql'` or `'sqlite'`. A configuration imported from phpMyAdmin (`pma-import.ts`) produces MySQL servers as before. In the Docker environment `BMA_ENGINE` sets the engine of the one server and `BMA_ENGINES` (a comma list, like `PMA_HOSTS`) that of each; neither has a `PMA_` name. PostgreSQL support is stable since 1.4.0, SQL Server and SQLite support since 1.5.0.
- **`Servers[i].neutral_api`** (BetterMyAdmin only, default `false`): a MySQL or MariaDB server is also served by the engine-neutral API, on the login's own connections. Experimental; it has no effect on a PostgreSQL server, which is always served that way.
- **Shared keys keep their meaning**: `host`, `port` (empty: the engine's default port), `socket`, `ssl` and the `ssl_*` keys, `user`, `password`, `auth_type` and the sign-on keys, `only_db`, `hide_db`, `verbose`, `max_connections`, `AllowNoPassword`, `AllowRoot` (PostgreSQL: the `postgres` role and any superuser), `AllowDeny`.
- **Engine keys** are declared by the engine's descriptor (`connectionSettings`) and live in the same `Servers[i]` object, marked `bma`. PostgreSQL: `maintenance_db` (default `postgres`; the database of server-scope pages and of the login probe), `ssl_mode` (`disable`, `allow`, `prefer`, `require`, `verify-ca`, `verify-full`; when unset derived from the shared keys: `prefer` without `ssl`, `require` with `ssl` and `ssl_verify` off, `verify-full` otherwise), `application_name` (default `BetterMyAdmin`), `show_system_schemas` (default false). MySQL: `server_public_key` (default unset) and `allow_public_key_retrieval` (default true), which say where the server's RSA public key comes from when a `caching_sha2_password` login is made over TCP without TLS; the control link has them as `control_*`.
- **Keys that only MySQL reads** (`compress`, `DisableIS`, `SessionTimeZone`, `pmadb` and its table names, the `control*` keys, `tracking_*`) are ignored for other engines; the setup checks say so when one is set on a non-MySQL server.
- **`ConsoleIdleTimeout`** (BetterMyAdmin only, seconds, default 600) and **`ConsoleTransactionIdleTimeout`** (default 3600): how long a console tab that runs nothing keeps its session on the database server, and how long while that session has a transaction open (never less than the first). [A console tab that is left alone](#a-console-tab-that-is-left-alone).
- **`ExactCountLimit`** (BetterMyAdmin only, default 50000): a count that may be an estimate (`mode: 'auto'`) is taken exactly while the server expects no more than this many records and is the server's estimate above; 0 takes the estimate whenever there is one. The answer carries it (`Count.exactLimit`), and the server scope (`neutral.exactCountLimit`).
- **`MysqlMinVersion`** stays MySQL's. PostgreSQL's minimum is a constant of its engine (15), with a message of the same form.

## Stored metadata

phpMyAdmin's configuration storage (`pmadb`) is a set of MySQL tables on the MySQL server, addressed by `(db_name, table_name)`. It stays exactly that, for MySQL servers that have it.

For every other server the store is the local SQLite store (`DataDir/local-metadata.sqlite`), already behind `MetadataDriver` for seven per-user features. Its tables are keyed by server, user and `refKey(ObjectRef)`. The features that are pmadb-only today move behind the same driver interface one by one, as PostgreSQL needs them: internal relations and display columns first (the designer, the knowledge graph and suggested relations read them), then column comments and transformations, export templates, saved designer pages (the neutral Designer already keeps its pages there: [The Designer on an engine-neutral server](#the-designer-on-an-engine-neutral-server)). Tracking and central columns stay MySQL features until asked for.

A PostgreSQL-side store (a `bettermyadmin` schema on the server, shared between installations) is possible behind the same interface and is not planned for the first releases ([open decision 7](#open-decisions)).

## Sign-on across engines

`auth_type = 'signon'` is engine-neutral up to the connection: another application authenticates the user and hands over a database user and password in the encrypted `SignonSession` cookie (`apps/server/src/auth/signon.ts`); `SignonPage` lets a JavaScript module be that application on BetterMyAdmin's own port (`auth/signon-page.ts`), and its `agentCredentials` export does the same for the agent API and MCP (`agent/auth.ts`). The login that follows (`checkRules`, `connectLogin`, `storeLogin`) goes through `Connector.probe` and needs no sign-on-specific change.

What is not neutral lives outside this repository: a single sign-on page (the `phpmyadmin-sso` deployment's `signon.mjs`) derives a database user and password from a proxy's identity token and **creates that user itself**, with its own `mysql2` connection, `CREATE USER IF NOT EXISTS ?@? IDENTIFIED BY ?` and `ALTER USER`, against one host taken from the environment. That hard-codes MySQL and server 1.

The design moves provisioning behind the engine and hands the page a helper:

```ts
/** The engine's `provisioning` feature port. Every method throws when the engine or the server refuses. */
interface LoginProvisioner {
  /**
   * Makes sure a login with this name and password exists, with no privileges beyond the engine's
   * defaults for a new login. Runs on a session of an account allowed to create logins.
   */
  ensureLogin(admin: Session, login: ProvisionLogin): Promise<EnsureLoginResult>
  /**
   * The name the engine can store for an identity (length and character limits), or an error.
   * `server` is what an earlier session said of the server; without it, the limits every flavour accepts.
   */
  loginName(identity: string, server?: Pick<ServerIdentity, 'flavor'>): { name: string } | { error: string }
  /**
   * Stops the login from connecting, without dropping it or what it owns: how a timed access grant
   * ends. `host` is for engines with `accounts.hosts`.
   */
  lockLogin(admin: Session, name: string, host?: string): Promise<LockLoginResult>
  /** Lets a locked login connect again. `ensureLogin` does not unlock. */
  unlockLogin(admin: Session, name: string, host?: string): Promise<{ changed: boolean }>
}
interface ProvisionLogin {
  name: string
  password: string
  /** MySQL: the host part (default '%'). Ignored by engines without `accounts.hosts`. */
  host?: string
}
interface EnsureLoginResult {
  created: boolean
  passwordChanged: boolean                        // false only when the stored password could be read and matches
  outcome: 'created' | 'updated' | 'unchanged'
}
interface LockLoginResult {
  changed: boolean                                // false: it was locked already; true also when the engine cannot tell
  terminated: number | null                       // connections the engine ended; null: none, they are the caller's
}

// added to SignonPageContext and to the agentCredentials context
interface SignonProvisioning {
  /** The signon servers this page serves: index, display name, engine id, whether it can provision. */
  servers: readonly { index: number; name: string; engine: EngineId; canProvision: boolean }[]
  /**
   * Connects to `server` (its configured host, port and TLS settings) as `admin`, ensures the login,
   * and disconnects. Throws when the engine has no provisioner.
   */
  ensureLogin(req: { server?: number; admin: { user: string; password: string }; login: ProvisionLogin }):
    Promise<EnsureLoginResult>
  loginName(identity: string, server?: number): string
}
```

Per engine:

| Engine | `ensureLogin` | `lockLogin` / `unlockLogin` | Needs | Notes |
|---|---|---|---|---|
| MySQL, MariaDB (`engine-mysql/src/server/provision.ts`) | `CREATE USER IF NOT EXISTS 'name'@'host' IDENTIFIED BY …`, then `ALTER USER … IDENTIFIED BY …`, the values escaped for the session's `sql_mode` | `ALTER USER … ACCOUNT LOCK` / `UNLOCK`. Open connections stay open; the application drops its own. | `CREATE USER` privilege | What the sign-on page did; names up to 32 characters (80 on MariaDB), longer ones are refused unless `loginName` is asked to shorten them (revision 7). `ensureLogin` never answers `unchanged`, and `lockLogin` always `changed: true`: neither state is asked of the server |
| PostgreSQL (`engine-postgresql/src/server/provision.ts`) | Look the name up in `pg_roles`; `CREATE ROLE "name" LOGIN PASSWORD …` (no other attribute) or `ALTER ROLE "name" PASSWORD …`. There is no `CREATE ROLE IF NOT EXISTS`; a concurrent create (42710) is retried as an alter. | `ALTER ROLE … NOLOGIN` / `LOGIN`, and `pg_terminate_backend` for the role's sessions when the creator may signal them | `CREATEROLE`, or a superuser | See below |
| MongoDB (later) | `createUser` with `roles: []`, or `updateUser` | | `userAdmin` on the authentication database | |

PostgreSQL details, as built and tested on 15 and 19:

- **Password.** When `password_encryption` is `scram-sha-256` and the password is printable ASCII, the engine sends a SCRAM-SHA-256 verifier it computed (random 16-byte salt, 4096 iterations), so the clear text is not in the server's statement log. For any other password, or with `md5` encryption, the clear text is sent and the server hashes it (SASLprep is the server's job then).
- **Unchanged or updated.** Only a superuser can read `pg_authid.rolpassword`. With one, a password that already matches is left alone (`passwordChanged: false`); a `CREATEROLE` creator always sets it.
- **Names.** A name of up to 63 bytes (UTF-8) is kept, case included, and always quoted. A longer one is cut at a character boundary to at most 54 bytes and gets `~` and the first eight hexadecimal digits of the SHA-256 of the whole name. Empty names, names with NUL and names starting with `pg_` are refused.
- **Privileged roles are not singled out.** As with MySQL, an existing role of the derived name has its password set whatever its attributes, when the server lets the creator account do so (from PostgreSQL 16 a `CREATEROLE` creator may only alter roles it has `ADMIN OPTION` on). Name the logins so that an identity cannot coincide with an administrative role.
- **Roles it will not touch.** An existing `NOLOGIN` role is not given a password (it is a group, or a login that was locked: sign-on does not reopen it), and `unlockLogin` refuses a role that has members.
- **PostgreSQL 16 and later.** A `CREATEROLE` role may only alter roles it has `ADMIN OPTION` on, which it gets for each role it creates. One creator account must therefore make all the logins of a server; a role made by someone else is answered with the server's permission error (42501). The same creator usually may not end the sessions of its roles (`lockLogin` then reports `terminated: null`) unless it is granted `pg_signal_backend`.

Both engines have the provisioner as `engine.feature('provisioning')`. It is separate from the accounts port; on PostgreSQL `signon.provision` is on for a superuser or a role with `CREATEROLE`.

The helper remembers the flavour of each server its creator account has connected to and passes it to `loginName`. The first sign-on to a server therefore names the login inside the creator's session, after the flavour is known; later ones name it before connecting, as the agent API's reuse of a made login needs.

Rules that hold for every engine: the created login has no privileges, access is granted afterwards by an administrator, and revoking the identity at the proxy plus dropping the login ends access. Two PostgreSQL facts must be in the deployment notes because the tool cannot change them: `pg_hba.conf` decides whether a password login from BetterMyAdmin's address is accepted at all, and a new role can connect to every database that leaves `CONNECT` granted to `PUBLIC` (the default), although it can read nothing there until granted.

**Several servers behind one sign-on.** Servers of different engines can share one `SignonPage` and `SignonURL`. When more than one does, the page gate adds the server the user asked for to the redirect (`?server=N`; a SignonURL used by one server is redirected to exactly as configured), `ctx.server` is that server, and the pipeline signs on to it and writes that server's `SignonSession`. The agent API resolves the server from the request path and passes it to `agentCredentials`, which receives the same helper, so a service's login is created on the server it addresses. Servers that share a page need a `SignonSession` cookie name each.

**The helper, as built** (`apps/server/src/auth/signon-provisioning.ts`). `ctx.signon` of a `SignonPage` module and of its `agentCredentials` hook, and the second argument `{ request, signon }` of a `SignonScript` function, implement `SignonProvisioning` and add the pipeline:

| Member | What it does |
|---|---|
| `signOn(request, { sources, policy, admin, server?, gate?, requireVerified? })` | Source → gate → policy → `ensureLogin` on the server as the creator account → `{ status: 'ok', identity, server, credentials, data, cookie, expiresAt }`, `{ status: 'denied' \| 'pending', message }`, or null when no source knows the request |
| `page(request, opts)` | A complete sign-on page over `signOn`: `?logout`, the callback of an interactive source at `<SignonURL>/callback`, the redirect to its login page, and plain pages for "no identity" (401), "refused" (403) and "the login could not be made" (502, the cause goes to the log) |
| `agentCredentials(request, opts)` | `signOn` for the agent API. The login is made once per process, identity and password, then reused, as agent requests sign on each time |
| `ensureLogin`, `loginName`, `lockLogin`, `unlockLogin`, `sessionCookie` | The single steps, for a module that needs its own flow |
| `sources.*`, `policies.*` | The identity sources and login policies below, ready to configure |

The creator account's user and password are given by the module (`admin`, one or per server); there is no configuration key for them yet. The provisioning connection is outside the logins' pools and none of its statements reach a statement log. A module written before the helper existed receives the same context as before plus this one field, and the `SignonSession` cookie it writes is unchanged; `apps/server/examples/signon-oidc.mjs`, `signon-cloudflare.mjs` and `signon-netbird.mjs` are whole modules of about twenty lines.

The server side selects the provisioner by `Servers[i].engine` from a table in `auth/signon-provisioning.ts` that holds MySQL and PostgreSQL. The PostgreSQL entry opens its own one-connection sessions with the creator's credentials through the engine's connector and hands them to `engine.feature('provisioning')`; a login the helper made on a PostgreSQL server of the configuration signs on through the ordinary `signon` gate (`apps/server/test/pg/auth.pg.test.ts`). The table becomes a call on the registry when the MySQL provisioner is a port of its engine too.

### Identity sources

Who the user is and how a login is made for them are separate steps, and the first one must be replaceable: a deployment that signs on through Cloudflare Access today may move to NetBird or to plain OpenID Connect. The sign-on module is therefore a pipeline, each part behind a small interface:

```
IdentitySource  →  AccessGate  →  naming and password policy  →  engine provisioner (ensureLogin)  →  SignonSession cookie / agent credentials
```

**OpenID Connect is the default path for people**: they log in at the identity provider, the ID token is signed, its subject is stable, and its groups claim arrives in `Identity.groups`. NetBird (or any VPN) is then the network gate in front, not the identity. The header sources and Cloudflare Access remain for deployments that have them and for migrations.

```ts
interface Identity {
  /** Stable, unique id within the source. The password derivation and service names are built on it. */
  subject: string
  email?: string
  displayName?: string
  groups?: readonly string[]
  kind: 'person' | 'service'
  /** true: the source checked a signature. false: the values are only as good as the network path. */
  verified: boolean
  /** The source that produced it ('cloudflare-access', 'netbird-proxy', 'oidc', 'trusted-header'). */
  source: string
}

interface IdentitySource {
  readonly id: string
  /**
   * The identity a request carries. Null: this source has nothing to say about the request, and the
   * next one is asked. Throws IdentityRejected: it carries a credential of this source that is
   * refused, and no other source is asked.
   */
  identify(request: Request, ctx: IdentifyContext): Promise<Identity | null>
  /** Interactive sources: where to send a browser that has no identity yet, and the way back. */
  loginRedirect?(request: Request, returnTo: string): Promise<Response>
  handleCallback?(request: Request): Promise<CallbackResult | Response>
  /** Where "log out" should also end the session at the source. */
  readonly logoutUrl?: string
}
interface IdentifyContext {
  clientIp: string                                // after TrustedProxies
  peerIp?: string                                 // the socket's peer: the reverse proxy when there is one
}
interface CallbackResult {
  identity: Identity
  returnTo: string
  setCookies?: readonly string[]                  // Set-Cookie values the response must carry
}
class IdentityRejected extends Error {
  readonly source: string                         // the id of the source that refused
}

interface LoginPolicy {
  /** The database login of an identity on a server: name (through the engine's `loginName`) and password. */
  credentials(identity: Identity, server: { index: number; engine: EngineId }): { name: string; password: string; host?: string }
}
```

Several sources are configured in order and the first that identifies the request wins (`firstOf`), so two can run side by side during a migration. The page tries the sources on every request and falls back to the first interactive source's `loginRedirect`. `agentCredentials` runs the same sources without the interactive steps.

A source answers null when the request carries nothing of its kind, and refuses (`IdentityRejected`) when it carries a credential that does not check out: a forged token or a header from the wrong peer ends the search instead of falling through to a weaker source. Sources receive the address of the connecting peer next to the client address after `TrustedProxies`, because a header source must check the proxy, not the forwarded client.

The sources (`apps/server/src/auth/identity/`, unit-tested without a network: signing keys and a stand-in provider are injected):

| Source | Reads | `verified` | Notes |
|---|---|---|---|
| `cloudflare-access` | The `Cf-Access-Jwt-Assertion` JWT: `email`, `sub`, `custom.name`; a service token has an empty `sub` and its client id in `common_name` (`kind: 'service'`) | true when the team domain and audience are configured and the signature, audience, issuer and expiry check out; otherwise false | What the deployment does today |
| `netbird-proxy` | NetBird's reverse proxy in "NetBird-Only" mode: `X-NetBird-User` (the peer owner's email, else the peer's name) and `X-NetBird-Groups` (comma-separated group names) | false | The headers are plain and unsigned, and their values are not guaranteed unique or stable. Usable only when the backend is reachable solely through the proxy: the source requires a configured list of trusted proxy addresses and refuses the headers from any other peer. The mode needs a self-run proxy and was beta as of NetBird v0.85.0 (December 2026). |
| `oidc` (the default) | Authorisation-code flow with PKCE against any OpenID Connect provider (the one NetBird uses, Keycloak, Zitadel, Authentik, Entra ID, Okta, Google): discovery, redirect with state and nonce, the callback at `<SignonURL>/callback`, then the ID token's signature (RS256, PS256, ES256 against the provider's keys), issuer, audience, expiry and nonce. `sub`, `email`, `name`, and the groups claim: a configurable name or dotted path, default `groups`, optionally completed from UserInfo | true | Uses only `node:crypto` and `fetch`. Nothing is kept on the server between redirect and callback: state, nonce, PKCE verifier and the page to return to are in a ten-minute cookie sealed with the application's secret. An ID token whose `email_verified` is false is refused. With `bearer`, a request without a browser may send `Authorization: Bearer <JWT of the same issuer>`; a token without an email is a service identity |
| `trusted-header` | A configurable header pair in the `Remote-User` / `Remote-Groups` style | false | Same trusted-proxy rule as `netbird-proxy` |

An unverified identity is accepted only from a trusted proxy address, and a deployment can refuse unverified identities altogether. Groups are carried for the policy to use (a group can decide which servers a person may sign on to); they are not mapped to database privileges, which stay with the database administrator.

The **policy** (`auth/login-policy.ts`) is what the deployment's module did: the name is the email (or `svc-<client id prefix>` for a service, the subject for a person without an email), passed through the engine's `loginName`. Two policies exist. `legacy` derives the password as before, `md5(sub . SSO_SALT)` with its tail replaced by a static suffix; golden tests hold it to the old module's output byte for byte, so existing logins keep working. `hmac` is HMAC-SHA-256 of the server index and the subject under a secret of at least 32 bytes, and is what new deployments should use.

Changing the source changes the subject. Two consequences follow and belong in the migration notes of any deployment that switches: the derived password of every person changes, which `ensureLogin` absorbs by resetting it on the next sign-on (the login and its grants stay, because the name is the email); and a service identity gets a new name, so its login is new and must be granted again.

Machine clients are the open point. A Cloudflare service token is an identity of its own; NetBird has no direct equivalent. The candidates are one NetBird peer per machine (the proxy then reports the peer's name as the user) or a bearer token checked by the proxy (which carries no identity, so every machine would share one login). See [open decision 13](#open-decisions).

The sign-on module then contains the pipeline's configuration only (which sources, which policy) and no SQL. The deployment's module is switched to the helper in its own repository, and keeps working unchanged until then.

### Access gate

Between identity and login sits one optional decision: may this identity sign on to this server now, and until when.

```ts
type AccessDecision =
  | { allow: true; until?: Date }                              // until: the sign-on ends then
  | { allow: false; pending?: boolean; message?: string }      // refused, or waiting for an approval

type AccessGate = (identity: Identity, server: { index: number; name: string; engine: EngineId }) =>
  AccessDecision | Promise<AccessDecision>

/** The configuration of one sign-on: the steps before the engine's provisioner. */
interface SignonPipeline {
  sources: IdentitySource | readonly IdentitySource[]
  gate?: AccessGate                               // default: everybody a source identifies is let in
  policy: LoginPolicy
  requireVerified?: boolean
}
```

The pipeline has the seam and nothing behind it: `signOn` takes `gate`, and without one everybody a source identifies is let in, as before. What the seam guarantees:

- The gate is asked on every sign-on, before any login is made or changed. `denied` and `pending` create nothing.
- `until` caps the sign-on. The `SignonSession` carries it (`BMA_signon_expires`, a key that is absent without a gate, so the cookie is otherwise as phpMyAdmin's), the cookie's lifetime is the shorter of `SignonCookieParams.lifetime` and the time left, and a page request with a `SignonSession` past its end drops the server's login from the session and goes back to the sign-on page, where the gate is asked again.
- The engines can close a login: `lockLogin` and `unlockLogin` (above). The pipeline never unlocks by itself: `ensureLogin` refuses a locked PostgreSQL role, and a locked MySQL account fails at the connection.

Where grants come from is the gate's business. It may be a few lines in the module (a group in `identity.groups`), a call to an external system that owns requests and approvals (an API or webhook; the gate maps its answer to the three outcomes), or a workflow built into BetterMyAdmin. Timed access ("request with a reason, an administrator approves for some hours, the login is locked at the end") is the case in view. **The whole workflow is parked** ([open decision 14](#open-decisions)): who stores grants, the request and approval pages, notifications, the expiry sweep that locks logins and ends sessions, and the audit trail are not designed here and nothing of them is built. A gate that returns `until` today limits the sign-on cookie and the page gate; it does not lock the database login at expiry.


### Sign-on, second pass

What the first deployment of the pipeline asked for, all in `apps/server/src/auth` and none of it engine-specific:

- **Gates to compose** (`auth/gates.ts`, `signon.gates`): `allowGroups`, `allowEmailDomains`, `allowClients`, `allOf`, `anyOf` and `httpGate`. The HTTP gate lets nobody in when its service does not answer, unless `failOpen` is set.
- **The gate's answer is kept** for agent requests (`reuse: true`): `gateCacheMs` (30 s), a grant never beyond its `until`, a refusal 3 s, at most 2000 answers, keyed by server and by everything of the identity a gate can read. Dropped on log out, on `lockLogin` and by `signon.forgetAccess`.
- **Log out with several sources** leads to the page of the source that identified the session: `firstOf` answers `logoutUrlOf(sourceId)`, and the session carries `BMA_signon_source`. A page with one source writes the same cookie as before.
- **The ready-made page** can show a choice instead of redirecting (`landing: 'choose'`) and a user name / password form (`passwordForm`), with a token bound to a `SameSite=Strict` cookie and an origin check.
- **`signon.identify`** answers the identity or the rejection before the gate; `signon.request` has `clientIp` and `peerIp`.
- **Key rotation**: an unknown key id refetches the JWKS at once, at most twice in 10 s and once per key id in 10 s.
- **The agent API serves every engine** (`docs/features/16-agent-api.md`). `agentCredentials` is the sign-on of a machine client on each: on an engine with accounts it returns the login the pipeline made (`svc-<client>`), on SQLite the person (`person: {email, groups}`), and the request then runs as exactly that.

### One sign-on, several servers

A person who signed on to one `signon` server and chooses another in the interface is not asked again, whichever engines the two have.

What happens without this: the session has a login for the first server only. The first API request for the second (`/api/servers/2`) is a `401 AUTH_REQUIRED`, and only a full page load of `/s/2/…` reaches the page gate (`auth/page-gate.ts`), which sends the browser to the `SignonURL`. A client that shows a login prompt on `AUTH_REQUIRED` therefore asks a person who is already identified.

What the server does:

- **The refusal says where to sign on.** The `401` of a `signon` server without a session carries `error.signon: {url, returnParam}`, and so does the `reload` failure of `GET /api/auth/state`. For a `SignonPage` of this application `url` is the `SignonURL` with `?server=N` (always, also when one server uses the page) and `returnParam` is `return`. For another application's login page `url` is the `SignonURL` as configured and `returnParam` is `null`: that page comes back by itself.
- **The page takes a return address.** `GET <SignonURL>?server=N&return=<path>`: after the sign-on the browser is sent to `<path>`. Only a path of this host is taken (`/…`, no scheme, no `//`, no backslash, not the sign-on page itself); anything else is `/`. The address is kept in a cookie across the steps of a sign-on that needs some (a redirect to an identity provider, a form), as the page gate keeps the one it remembers.
- **No question when the identity is known.** With `reuse: true` the page signs on whoever its sources identify. A source that reads every request (a proxy header, a session of the organisation's portal) answers at once: one request to the page, one redirect back, the second server's own session cookie set. A source that needs the browser (OIDC) goes by the provider, which answers without interaction while its own session lives. A password form cannot be silent.
- **Sessions stay apart.** Each server has its `SignonSession` cookie and its login in the session; signing on to the second leaves the first as it was, in both directions.

What the client does (`apps/web`, not part of this work): where the API client meets `AUTH_REQUIRED` with `error.signon`, or the auth state a `reload` failure with `signon` — `lib/api` and the server chooser — it navigates instead of showing a prompt:

```ts
const { url, returnParam } = error.signon
const back = location.pathname + location.search
location.assign(returnParam === null ? url : `${url}${url.includes('?') ? '&' : '?'}${returnParam}=${encodeURIComponent(back)}`)
```

Tested in `apps/server/test/pg/signon-switch.pg.test.ts` with a MySQL and a PostgreSQL server on one `SignonPage`, in both directions.

### A console tab that is left alone

A tab of the SQL page keeps a session on the database server (capability `query.session`), and the server keeps it only so long: `apps/server/src/engines/console-sessions.ts` ends a session that ran nothing for `ConsoleIdleTimeout`. Ending a session rolls back what it had open, so three things make that visible:

- **The limit is told.** Every `execute` of a tab answers `idleExpiresAt`: when its session ends if nothing uses it. The server scope has both limits (`neutral.console: {idleTimeout, transactionIdleTimeout}`, seconds).
- **A transaction is kept longer.** While the last run left a transaction open (or failed and waiting for its rollback) the limit is `ConsoleTransactionIdleTimeout`. A page that shows the tab can hold it: `POST execute/keep-alive {tab}` counts as use and answers `{alive, transaction, idleExpiresAt, expired}`. It opens no session. When a login is at its limit of sessions, a tab without a transaction makes room before one with.
- **A lost transaction is said.** When a session is ended with a transaction open, the tab's next `execute` is a `409 CONSOLE_EXPIRED` with `transactionRolledBack: true`, once; the request after it starts a new session. `keep-alive` answers `expired: true` until then, without using the news up. A session that had nothing open ends without a word, as before: the next run opens another (its temporary tables and settings are gone).

What the client does (`apps/web/src/features/engine`, the SQL page; not part of this work): while the page is visible and the tab's last answer had `transaction` `open` or `failed`, call `execute/keep-alive` at an interval well below `neutral.console.idleTimeout` (a third of it), and stop when the page is hidden; show `idleExpiresAt` next to the transaction state when it is near; on `expired: true` or `CONSOLE_EXPIRED` show a notice that the transaction was rolled back, in place of the result, and do not send the statement again by itself.

### What the object pages ask for

Additions to the neutral API made for the pages of single objects; every one is a new member or a new route.

| Asked for | Answer |
|---|---|
| Administration tabs from the server | `ServerScope.neutral.adminTabs` (server level) and the same keys at the end of `EngineScope.tabs` (database, schema, container), from the connection's capabilities and the engine's ports. |
| What can be done with a tree node | `TreeNode.actions`: the actions of the node's object kind (`create` on a group heading, the others on an object); a member of an extension has none. |
| What a table, routine or type is, read only | `POST [ns]/objects/facts {ref}` → `{kind, properties, values}`: the `PropertySpec[]` and the values in one answer. The kinds with a form of their own (`objects/kinds`) are not repeated there. An argument of a routine says whether it has a default (`args[].hasDefault`). |
| A definition as the parts of a form | `POST [ns]/objects/parts {kind, property, text}` → `{parts}` (`DdlPort.takeApart`; `null`: the definition stays text), or `{kind, property, parts, named?}` → `{text}` (`DdlPort.putTogether`; parts that are no definition are `400`). `named` is what the form calls a new object the text has to name (`{name, namespace?}`). Nothing is run; a field without parts is `400`, an engine without the methods `404 UNSUPPORTED`. |
| A statement about an object, for the query page | `POST [ns]/objects/statement {ref, action, values?}` → `EngineStatements` (`DdlPort.statement`): `invoke` a function or a procedure with the values of a form, `refresh` a materialized view, `select` the records of a record container. The engine writes it and runs nothing; an action the object has none for is `404 UNSUPPORTED`. |
| A marker comment after a statement | `execute` sends a trailing comment with the statement, limited or not; the position of an error is still the statement's. |
| Privileges of the object a page shows | `POST [db]/privileges {ref}` in place of `{target}`: the engine names the target (`AccountsPort.targetOf`) and the report carries it as `target` for the changes that follow. A reference without privileges of its own is a `VALIDATION` error. |
| A grant in the database of the page | `POST databases/:db/accounts/changes` and `…/preview`: the same change, run on a connection to that database. |
| Only the changes the role may make | `GET accounts` → `changeKinds` is what the connected role may ask for (`AccountsPort.changeKindsFor`: without CREATEROLE no `create-role` or `drop-roles`, `membership` only with an ADMIN option); `allChangeKinds` is the engine's whole list. The server still decides each statement. |
| The classes of default privileges | `GET [db]/accounts/default-privileges` → `classes[]`: `{key, label, targetKind, privileges, perNamespace}`. |
| A CSV file with columns to leave out, records that are there | `POST …/import?fields=[…, null, …]&onConflict=skip`: a `null` in `fields` reads the file's column and stores nothing of it; `skip` keeps the stored record. The answer is `{records, skipped}`. Either option stages the file in a temporary table with the target's column types and moves it with one `INSERT … OVERRIDING SYSTEM VALUE … [ON CONFLICT DO NOTHING]`, so the import is still all or nothing; without them the file goes straight to `COPY` as before. |
| Storage parameters of a key's index | `ConstraintObject.indexOptions` in `packages/pg-ddl`: a primary key or unique constraint is scripted with its `WITH (…)`; for an exclusion constraint, whose text may end in a predicate, the parameters are set on the index after the constraint. |

## PostgreSQL engine notes

These are the decisions the design above depends on. The feature list and page designs belong to feature documents written with phases 3 to 5. What pgAdmin offers per object and tool, and which phase owns each item, is in [PostgreSQL coverage against pgAdmin](19-postgresql-coverage.md).

- **Driver**: `pg` (node-postgres, MIT) with `pg-cursor` / `pg-query-stream` for unbuffered reads and `pg-copy-streams` for COPY. Every query runs with an identity type parser and `rowMode: 'array'`, so values are the server's text and duplicate column names survive. `fields[].tableID` / `columnID` / `dataTypeID` / `dataTypeModifier` give `ColumnMeta.source` and the native type.
- **Supported versions**: PostgreSQL 15 to 19 (the majors in support in December 2026). 13 and 14 are tested best-effort and not promised.
- **Sessions**: pool per `(login, database)`; one maintenance connection per login; a dedicated session per SQL console tab (`query.session`), because temporary tables, `SET` and open transactions belong to a connection.
- **Catalogue queries** read `pg_catalog` (schema-qualified, so a `search_path` cannot shadow them), one file per query under `src/server/sql/<area>/`, with a variant in a `<min version>/` folder only where a major changed the query's shape. The loader picks the highest folder not above the server's version, per file (pgAdmin's rule).
- **Definitions**: there is no `SHOW CREATE TABLE` and no `pg_get_tabledef`. `DdlPort.definition` assembles `CREATE TABLE` from `pg_attribute`, `format_type`, `pg_get_expr`, `pg_get_constraintdef` and `pg_get_indexdef`, as pg_dump and pgAdmin do.
- **Statement splitting** is done by the engine (dollar quotes, nested comments, `BEGIN ATOMIC` bodies, psql's `\.`-terminated COPY blocks and `\restrict` lines in dumps), because a multi-statement simple query runs in one implicit transaction and `VACUUM` or `CREATE DATABASE` fail inside one. The engine's `sqlLanguage` port is `packages/pg-sql` (lexer, splitter, classification, `withLimit`, quoting) bound to the session's `standard_conforming_strings`; the psql layer is off there, because a session does not execute backslash commands. It has no formatter and no linter.
- **Editability** of a result: every column from one table OID, and the columns of one of that table's keys all present.
- **Edits** send values as text parameters cast to the column's declared type (`$1::schema.type`) and read the row back with `RETURNING`. A raw filter's own `$n` parameters are renumbered into the statement's list by the `pg-sql` lexer, so a `$1` inside a string or a comment is left alone.
- **Counts**: `reltuples` estimates with `quality: 'estimated'` for large tables, exact on demand.
- **Cancel**: `pg_cancel_backend(pid)` from the maintenance connection.
- **Non-superuser is the normal case** (managed services): `pg_roles` not `pg_authid`, statistics views degrade without `pg_read_all_stats`, `ALTER SYSTEM` may be disabled.
- **External programs**: none. Export, import and maintenance run over the connection; `pg_dump` and `psql` are used only by tests.

### PostGIS

Where the `postgis` extension is installed in a database, the connection to that database has the capability `types.spatial` and the engine serves the feature port `spatial`. Nothing is decided on the engine's name: a page offers the map when a column of representation `geometry` holds values in the form described here, and the route refuses with the capability missing.

- **Values.** A `geometry` or `geography` cell is the hexadecimal text of the value's EWKB, as the server sends it: the reference system (SRID), Z and M, empty values, collections and curves are all in it, so reading a cell and writing it back stores the same bytes. The web application decodes that text to EWKT for reading and editing (`apps/web/src/lib/engine/ewkb.ts`: every PostGIS kind including curves, TIN and polyhedral surfaces, numbers printed as the shortest text that reads back to the same double). Writes are text parameters cast to the column's type, so both forms are accepted, and the server refuses a kind or a reference system the column does not allow.
- **Type facts.** `TypeInfo.spatial` gives the kind, the SRID, the dimensions and whether the type is geodetic, parsed from the declared type (`geometry(PointZ,4326)`). The type list has a group "Spatial (PostGIS)" with declarations to start from. `raster` and `topogeometry` stay in "Extension and other types"; their values are made by functions (`ST_MakeEmptyRaster`, `toTopoGeom`), not typed, so `TypeInfo.readOnly` and `ColumnMeta.readOnly` carry a short explanation, the insert form leaves the column out (`editable: false`) and the grid gives it no editor and marks its header "read-only" with the explanation as its title. Both members are engine-neutral: any engine may set them for a type of the same nature.
- **Filters.** The type catalogue declares `stIntersects`, `stWithin`, `stContains`, `stDWithin` (two operands) and `stBbox` for `geometry`, and the same without within and contains for `geography`. They compile to `ST_Intersects` and the others, schema-qualified with the schema of the column's type, with the value and the distance as parameters.
- **Display.** `SpatialPort.display` prepares values for a map in one reading statement: a value whose SRID is neither 0, 4326 nor 3857 and is known in `spatial_ref_sys` is transformed to EPSG:4326 with `ST_Transform`; curves become line segments (`ST_CurveToLine`); Z and M are dropped (`ST_Force2D`). Each item says what was done (`reprojected`, `curves-approximated`, `dimensions-dropped`, `unknown-srid`, `not-drawable`). 4326 was chosen as the target because the map's base layer and the existing viewer read it without a projection library, so no dependency was added. The statement reads only; stored values are never changed. A value with an SRID the server does not know, or with none, is drawn as plain coordinates without the base map. TIN, polyhedral surfaces and triangles are not drawn and are counted as such.
- **Pages.** Browse and the result panel show EWKT in the grid and offer "Visualize GIS data" (the viewer of the MySQL pages: SVG, or OpenStreetMap when every drawn value is in 4326 or 3857). A cell is edited as EWKT text, and its editor has the geometry editor's **Edit/Insert** button too; whether a spatial column is typed as text is decided from its type (`TypeInfo.spatial`), so a column of an empty table is filled in the grid as well. When the geometry editor closes, focus returns to the cell's value, where Enter stores it. In the insert form a spatial field is a text line with the geometry editor of the MySQL pages next to it; the editor holds two-dimensional points, lines, polygons, their multiples and collections, and what it answers is written with the SRID of the column. Values with Z or M, curves and surfaces are typed as text. Structure shows the declared type with kind and SRID, and the access method of an index (`gist`, `spgist`, `brin`).
- **Export.** The engine's bulk formats include `geojson` (`packages/engine-postgresql/src/server/geojson.ts`) with `needs: 'types.spatial'`, `exportOnly: true`, extension `geojson` and media type `application/geo+json`: the transfer routes read these members of `BulkFormat` and decide nothing on a format's id, the options list and the result formats leave out a format whose capability the connection lacks, and the bulk import route and the import page leave out export-only formats. A table or a query becomes an RFC 7946 FeatureCollection streamed through COPY: one Feature per row, the geometry of the chosen spatial column (option `geometry`; empty: the first one) transformed to EPSG:4326 with `ST_Transform` for the file only, curves as lines, exterior rings counterclockwise, coordinates with up to nine decimals and no `crs` member; the other columns are the properties (another spatial column as EWKT text). A value without a reference system (SRID 0), or in one `spatial_ref_sys` does not have, is written as stored and counted in a `warnings` member of the collection (a foreign member, which RFC 7946 allows). A query is exported only when it reads, in a read-only transaction, like the CSV export. The result panel offers "GeoJSON — all rows" when the result has a spatial column and the connection's result formats include `geojson`. KML is not offered: no export plugin of the MySQL pages writes it.
- **Tests.** `docker/dev.compose.yml` has a `postgis` service (profile `postgis`, port 5420). `packages/engine-postgresql/test/pg/spatial.pgtest.ts`, `apps/server/test/pg/spatial-api.pg.test.ts` (the `spatial/display` route and the GeoJSON export over HTTP) and `tests/e2e/pg/spatial.pgspec.ts` run against it with `BMA_PG_PORT=5420` and skip on a server without the extension.

### A connection that ends under the application

The server can end a backend at any moment: `pg_terminate_backend` (the Activity page, an administrator), `DROP DATABASE … WITH (FORCE)`, a restart, a network that drops. node-postgres reports that with an `'error'` event on the client, also while a statement runs, and a pool listens only to the clients that wait in it. An `'error'` event without a listener ends a Node process.

- **Every client has a listener from its first moment** (`stateOf` in `server/session.ts`, attached when a pool makes a client and when a dedicated one connects). It records why the connection is gone (`lost`).
- **A lost client is never used again.** The statement that ran gets the server's error (`57P01`, kind `connection`) or, when the server said nothing, `08006`. Every later statement on that session is refused at once with the same kind; a pooled client is removed from its pool on release instead of going back; closing a cursor does not wait for an answer that cannot come.
- **A console tab says what it lost.** `execute` answers `sessionLost` and, when the tab's session had a transaction open, `transactionLost`: in the response when a statement met the loss, in the error (`502 ENGINE_ERROR`, kind `connection`) when the session was gone before a statement could run. The tab's next run opens another session.
- **A last resort in `main.ts`**: an uncaught error of a database connection is logged with its origin and does not end the process; any other uncaught error ends it as before. It is there for a listener that is missing somewhere else, not instead of one.

Tests: `packages/engine-postgresql/test/pg/lost.pgtest.ts` and `apps/server/test/pg/connection-lost.pg.test.ts` (under a statement of a pooled, a dedicated and a tab's session, under a cursor, a browse, an export and an import, while waiting in the pool, and `DROP DATABASE … WITH (FORCE)`); the suites fail on any unhandled error.

## SQL Server engine notes

`packages/engine-mssql` is the mandatory core (connector and sessions, catalogue, data port, type catalogue, capabilities) and the `sqlLanguage` port, built on revision 3 of the interface with no workaround left in it. `packages/mssql-sql` is T-SQL as text. The server registers it (see *Registration* below); the user documentation is `docs-site/sqlserver.rst`.

- **Versions.** Supported and tested: SQL Server 2017, 2019, 2022 and 2025 (`mcr.microsoft.com/mssql/server`, the `mssql` profile of `docker/dev.compose.yml`, ports 14317, 14319, 14322 and 14325). The engine's own queries are written for **SQL Server 2012** (`OFFSET … FETCH` and nothing later: no `STRING_AGG`, `TRIM`, `CONCAT_WS`, JSON functions, `DROP … IF EXISTS`, `CREATE OR ALTER`), so 2012 to 2016 are expected to work and are not promised; a server older than 2012 is refused at sign-in with a message that says so. `packages/engine-mssql/test/baseline.test.ts` reads every string and template literal under `src/server/` as T-SQL and fails on a function, clause or catalogue column that came after 2012. Text for a newer server goes in `src/server/gated/` (not read by the test; none exists yet) behind `atLeastMajor(identity, n)`.
- **Driver.** `tedious` 20.4.4 (MIT), pinned, with one patch (`patches/tedious@20.4.4.patch`): a switch, `setTextValues(true)`, that makes the value parser return exact numerics, money and the date and time types as text instead of JavaScript numbers and `Date`s (a `decimal(38, 10)` does not fit a double, a `datetime2(7)` does not fit a `Date`). The engine turns it on when it loads. The switch covers console results; **the data port does not depend on it**: it reads every column through a `CONVERT` to text chosen per type (`types.ts`), so a browsed value is the server's own text whatever the driver does. The pin is exact because the patch is against that file; `pnpm-workspace.yaml` lists `tedious@20.4.4` under `minimumReleaseAgeExclude` because the release was younger than the workspace's 14 days when it was added, and the entry is to be removed once it is not.
- **Azure sign-in is not there.** `tedious` depends on `@azure/identity` and `@azure/keyvault-keys` for Microsoft Entra authentication and Always Encrypted key stores. Both are replaced through `pnpm.overrides` by two small workspace packages whose classes throw when constructed, so none of their dependency tree is installed and `pnpm licenses:check` passes. The engine offers **SQL logins only** (user and password); a connection never reaches the replaced code.
- **Encryption.** `encrypt` is `mandatory` by default (`strict` for TDS 8, `optional` to allow a server that has none), and the server's certificate is checked: a self-signed one is refused unless `trust_server_certificate` is set for that server, or `ssl_ca` names the authority. An unknown value of `encrypt` or a `trust_server_certificate` that is not the boolean `true` leaves the defaults.
- **Connections.** A pool per login and database (four connections by default, closed after 30 s idle), because a SQL Server connection is in one database and `USE` on a shared connection would move the next borrower. A pooled connection is never moved: catalogue and data queries name other databases with three-part names. On release an open transaction is rolled back and the connection is reset (`sp_reset_connection`, the driver's `reset`), which drops temporary tables, puts every `SET` option back and returns to the database it was opened in; a connection that fails either step is closed. A borrower waits when all are out. A console tab has a dedicated session (`query.session`).
- **Cancel** is an attention on the connection that runs the statement: TDS has no way to stop a request from another connection short of `KILL`, which ends the session. `SessionTarget` is the id of a connection of this process. The statement fails with kind `cancelled` and the connection stays usable. An abort signal that fired before the text was sent keeps it from being sent, and a signal only ever cancels its own request.
- **Batches.** `split` cuts a script at `GO` lines the way sqlcmd does: `GO` alone on its line in any case, an optional count (`GO 5` runs the batch five times, `GO 0` not at all), an optional `--` comment; a `GO` inside a string, a quoted or bracketed name or a block comment is text. `packages/mssql-sql/test/differential.test.ts` compares the splitter with what sqlcmd sent to a server for 37 scripts (recorded in `test/fixtures/sqlcmd-sent.json` by `scripts/sqlcmd-oracle.ts`; `pnpm test:mssql` with `BMA_MSSQL_CONTAINER` set asks the sqlcmd of the server under test again). Three differences are on purpose: block comments nest, as for the server; a `GO` line sqlcmd cannot read (`GO x`) stays in its batch for the server to refuse instead of ending the script; sqlcmd's own commands and `$(variables)` are not read.
- **How a batch runs.** Without parameters the text is sent as a batch (`execSqlBatch`), so what it `SET`s, its temporary tables and its transaction stay with the session, as in any SQL Server client. With parameters it goes through `sp_executesql` with `@p0`, `@p1`, …: text as `nvarchar(max)`, bytes as `varbinary(max)`, and the server converts to the column's type (a `sql_variant` operand is cast to `nvarchar(4000)` first). No value is ever written into query text by the data port. Every statement of a batch yields its result or its count in order; `PRINT` and low-severity `RAISERROR` are notices; a statement that fails does not always end the batch, so results may follow a failure. Each failure is a notice of level `error` where the server sent it, with its line in the batch and the heading sqlcmd and Management Studio print (`Msg 8134, Level 16, State 1, Line 2`; severities 1 to 9 have the heading too, `PRINT` and severity 10 have none), and the batch's first error is the last item.
- **Errors.** Kinds by error number (`errors.ts`). `line` is the line within the batch; for an error inside a procedure the line is of the procedure's body, so `line` is null and `detail` names the procedure and its line. A batch that draws several messages (an unbalanced parenthesis gives 102 and then 105) is rejected by the driver with an `AggregateError`: the first message is the one reported. A sign-in refused because the database is not there is reported as `not-found` (4060), not as the 18456 that follows it.
- **Classification.** `classify` describes a batch from its words: its kind and effect, whether it is one statement (`single`), whether it returns rows, `USE` as `switchesTo`, and the statements that cannot run in a transaction (`standalone`). A batch that starts with a bare name is a procedure call, as the server reads it. Row limits are `OFFSET … FETCH` appended before `OPTION`, with `ORDER BY (SELECT NULL)` when the query has no order; a query with `TOP`, `OFFSET`, `INTO`, `FOR`, or `DISTINCT` or a set operator without an `ORDER BY`, is left alone.
- **Catalogue.** Database → schema → tables, views, procedures, functions, triggers, synonyms and user-defined types; the triggers on a database are listed under it after its schemas. Read from `sys.all_objects` and its companions with three-part names, system objects hidden unless `show_system_objects`. A synonym's node carries `target` when the object it names is in the same database (the server does not say from here what kind of object a name in another database is), and is browsable when the target is a table or a view. A column of an alias type has the alias as its `nativeType` (`schema.name`), a `typeRef`, and the representation and operators of the type under it. `search` covers a schema or every schema of a database. Comments are the `MS_Description` extended property.
- **Record identity.** The primary key, else a unique index that is not filtered and has no nullable column. A table with neither is addressed by the values of all its comparable columns, and a change takes one row (`TOP (1)`); text is matched exactly (`COLLATE Latin1_General_100_BIN2` and the length with a character appended), because under the usual collations `'a' = 'A'` and trailing spaces are ignored. Nothing physical is used: `%%physloc%%` is undocumented and moves with the row. A page of such a table without a sort sets `unstableOrder`. A view's records have no identity.
- **Changes** read the changed row back with `OUTPUT … INTO` a table variable, because `OUTPUT` straight to the client is refused on a table with enabled triggers. A change set runs in a transaction of its own, or after a savepoint when the session already has one open, and is undone as a whole when a change fails. An **identity** column is `'on-request'`: an insert with `explicitIdentity` brackets itself with `SET IDENTITY_INSERT … ON` and `OFF` in the same batch, any other value for it is `invalid-value`. A **rowversion** column is the record's `version` (`0x` and sixteen digits); a change that carries one applies only to that version and otherwise fails with `conflict`. Computed and rowversion columns are read and never written.
- **Capabilities** are those of the descriptor less what the connection lacks: in a read-only database the keys for writing are gone.

**Registration.** `apps/server/src/engines/registry.ts` lists the engine and the configuration accepts `engine: 'mssql'` with `default_database`, `encrypt`, `trust_server_certificate`, `host_name_in_certificate`, `application_name` and `show_system_objects`; the engine-neutral API and pages serve it, and the release smoke test (bundle and Docker image) logs in to a SQL Server, browses a table and reads its definition.

**Deferred**, with the reason for each:

| Item | Why |
|---|---|
| Editing a console result (`editableSource` answers null, no `identify`) | TDS does not say which table a result column comes from. It needs a second round trip per result (`sp_describe_first_result_set` with browse information) and the key columns added to the query; worth doing with the console page, not before. |
| Transaction state `failed` | The session reports `open` or `idle` as the server announces begin, commit and rollback. A transaction that can only be rolled back (`XACT_STATE() = -1`, inside `CATCH`) is not announced; reading it costs a query after every batch. |
| `version` of the rows of a console result | The grid sends the version of a browsed record (see *The console and the grid on it* under revision 3). A result of the query page has identities and no versions (`DataPort.identify` answers none), so an edit there is the last writer's. |
| `Level` and `State` of an error outside the messages | `EngineError` has the number (`code`) and the line. The heading with level and state is in the `label` of the message. |
| What a synonym into another database names | See *Catalogue* above. |
| `SearchRequest.parts` and `comments` | The search is by object name. |
| Sequences, table types as containers, partitioning, temporal and graph tables, columnstore details | Listed as plain objects or not at all; they belong to the structure and object pages. |
| Feature ports beyond the language: definitions and DDL, accounts, activity, settings, export and import | Phase 2 and later, as for PostgreSQL. |
| Windows, Kerberos and Microsoft Entra sign-in; Always Encrypted | See *Azure sign-in is not there*. |

- **The query page.** A script is cut at `GO` lines and each batch is a unit of the answer: its panel shows the batch, then two views. *Results* has every result set in a grid of its own under its number ("Result 1 of 3"); the last is paged, sorted and saved like any query's when the batch is one query. *Messages* lists in the server's order what the batch printed, the rows each statement affected, where each result came, and every failure under its `Msg …, Level …, State …, Line …` heading; a failure that names a line of the batch says which line of the script that is, is marked on that line in the editor, and a click on it selects the line. A batch that failed opens on Messages, one that returned results on Results, one that said nothing shows "Commands completed successfully." `GO n` gives a panel per run ("run 2 of 5", at most 1000). A script goes on after a failed batch unless *Continue after an error* is unticked, as sqlcmd and Management Studio do; for the other engines the box starts unticked, as before. The editor's dialect (`sql-mssql`) has the reserved words of `packages/mssql-sql`, T-SQL's types and functions, a rule under each `GO` line (not under a `GO` inside a string or a comment), and completes tables, views and columns, bare and after their schema.
- **Completion and what a table offers.** `completion` at a database gives the tables and views of every schema that is not the system's (a console at the database writes `schema.name`), at a schema those of the schema. `describe` lists `insert`, `update` and `delete` among a table's features when the login has the permission (`HAS_PERMS_BY_NAME`) and the database is not read-only; a view is browsed only.

Tests: the browser tests of the query page and the edit grid are `tests/e2e/mssql/console.msspec.ts` and `grid.msspec.ts`, run once per version with `pnpm exec playwright test -c tests/e2e/mssql/playwright.console.config.ts` after `pnpm --filter @bettermyadmin/web build` (`BMA_MSSQL_PORT` chooses the server). Unit tests of both packages are in the `unit` project (`pnpm test`). The tests against a server are `packages/engine-mssql/test/db/*.dbtest.ts`, run by `pnpm test:mssql` once per version (`BMA_MSSQL_PORT`, and `BMA_MSSQL_HOST`, `BMA_MSSQL_USER`, `BMA_MSSQL_PASSWORD`, `BMA_MSSQL_CONTAINER`): the conformance suite with no listed violation, then batches, connections and the pool, the catalogue on every kind of object, the data port on identity, rowversion, computed columns, triggers and keyless tables, and the language port by running what it writes. A SQL Server container needs about 2 GB; run two at a time on a small machine.

## SQLite engine notes

`packages/engine-sqlite` is the mandatory core (connector and sessions, catalogue, data port, type catalogue, capabilities) and the `sqlLanguage` and `definitions` ports, built on revision 4 of the interface. `packages/sqlite-sql` is SQLite's SQL as text. The server registers it: see *Registration* below.

- **Mapping.** A server is a configured set of database files; it has no host, no port (`defaultPort` 0) and no accounts (`authentication: 'none'`). A database is one file of the set, under the name the configuration gives it. A schema is `main`, `temp` (listed when it holds something) or the name of an attached database. A connection is in one database, as for PostgreSQL: a catalogue or data request for another database than the session's is `not-found`, and the list of databases is read from the configuration without a connection.
- **Driver.** Node's own `node:sqlite` (`DatabaseSync`), no dependency. Node **22.20 or later** is required: 22.16 to 22.19 do not bind values to numbered parameters such as `?1`, and the engine says so when a connection is opened on an older one; the SQLite is the one Node bundles (3.54.1 in Node 26.15.1, the container image's). On Node 22 the module prints an `ExperimentalWarning` when it is loaded (Node 26 no longer does): the warning is turned off for the processes that load it (`--disable-warning=ExperimentalWarning` on the child's command line) and nowhere else. The server process itself never loads the module for this engine.
- **One process per connection.** `DatabaseSync` is synchronous, so a statement run in the server's process would stop every other request for as long as it takes. Two ways out were measured. *Bounded stepping in the server process* (a few hundred rows per turn) bounds the time between rows and nothing else: one `sqlite3_step` of a query that sorts, aggregates or joins without an index can run for minutes. *A worker thread per connection* keeps the event loop free, and cannot be stopped: `node:sqlite` has no interrupt and no progress handler, `worker.terminate()` waits for the step in progress (7 s in the measurement, for as long as the query ran), and so does `process.exit`. So each connection is **a child process** (`child_process.fork` of `src/server/worker.ts`, structured-clone messages): it can be killed at any moment, SQLite's journal or WAL makes that safe for the file (the transaction in progress is rolled back by the next connection that opens it), and a crash in SQLite on a damaged file takes the child and not the server. The cost is a process start per new connection (tens of milliseconds) and the memory of a Node process each; idle connections are kept per login and database (two, for 30 s) and at most 64 processes exist at a time: beyond that an idle one of anyone is closed to make room, and when none is idle the new connection is refused with kind `connection`. `better-sqlite3` was considered for this and would change nothing: it is synchronous as well and has neither an interrupt nor an authorizer. Node 24.10 added `DatabaseSync.setAuthorizer`; see *ATTACH* below for what it would replace.
- **Cancel** sets a flag the child reads between batches of rows (500 rows or 40 ms); a statement that has not answered 400 ms later is ended by killing the child. The request fails with kind `cancelled` either way; after a kill the session is gone, with its transaction and its temporary tables. `SessionTarget` is the id of a connection of this server process.
- **Which files may be opened.** The browser never supplies a path: a request names a database, and a name is looked up in the server's settings, never joined to anything.
  - `sqlite_files`: a list of `{ path, name?, read_only? }`. One file each; the name is the file's base name unless given.
  - `sqlite_directories`: a list of `{ path, name?, extensions?, recursive?, read_only? }`. Every regular file directly in the directory whose name ends in one of the extensions (`.db`, `.sqlite`, `.sqlite3`, `.db3` unless given, as one text or a list); with `recursive`, in its subdirectories too. A database is named by its path below the directory with forward slashes, after `name` as a prefix when given.
  - Paths are absolute. A key the rule does not know is a configuration error and the server offers nothing, so that a misspelt `read_only` does not grant writing. The record shape is what later phases add to (who may upload to or download from a rule, which sign-on groups may use it).
  - **Every open resolves again** (`files.ts`, in the child that opens the file): the configured path is `realpath`ed; for a directory rule the name must be one the rule could have listed (segments that are not empty, `.` or `..`, no backslash or NUL, the extension, the depth), and the `realpath` of the candidate must equal the directory's real path plus those segments, which rules out a symbolic link anywhere below the root as well as one that leaves it; for a file rule the file itself must not be a symbolic link. The result must be a regular file (not a directory, device, FIFO or socket) and its path must not start with `file:` or `:`. After the open, the device and inode of the open path are compared with those that were checked. A name that fails a check is `permission` ("refused"); a name no rule could list is `not-found`.
  - **Flags.** `node:sqlite` opens with URI filenames enabled and has no switch for it, so the engine never passes SQLite a path that came from anywhere but that resolution: an absolute real path, which SQLite reads as a plain file name. A read-only database is opened with `readOnly`; extension loading is off (`allowExtension: false`), `PRAGMA trusted_schema = OFF` and `cell_size_check = ON` are set on every connection.
  - A database is **read-only** unless its rule says `read_only: false` *and* its `allow.write` names the person (writing is granted per rule and per person, never assumed: a directory listed by mistake is exposed for reading only), and whatever the rules say when the file or its directory cannot be written by the server's user (a journal has to be created next to it); the capabilities for writing are then absent.
- **ATTACH.** `node:sqlite` in Node 22 has no authorizer, so user SQL is read before it runs (in the child, with the lexer of `sqlite-sql`), one statement at a time:
  - `ATTACH` is carried out by the engine, not by SQLite on the user's text. Its operand must be a string literal that is the name of a database of the same server (or `':memory:'` or `''`, SQLite's temporary databases), followed by `AS alias`; the engine resolves the name by the rules above and attaches the real path, read-only (`file:…?mode=ro`, written by the engine) when the database is. A path, a `file:` URI, an expression or a parameter is refused with `permission` and a message that says what is accepted.
  - `VACUUM … INTO` (writes a file anywhere) and assignments to `PRAGMA temp_store_directory` and `data_store_directory` are refused. `load_extension()` is refused by SQLite itself ("not authorized").
  - **Backstop.** After every statement of user SQL the child compares `PRAGMA database_list` with what it attached itself; a database it did not attach is detached, and if that fails the child exits. This is what holds if the reading above is ever wrong about a statement (SQL inside a trigger body cannot attach: SQLite does not allow `ATTACH` there).
  - What this does not cover, stated plainly: the virtual tables compiled into Node's SQLite are `dbstat`, `fts3`/`4`/`5`, `rtree` and `geopoly`, none of which reads a file by name; a Node built against a system SQLite with `csv`, `fileio` or `zipfile` would have them reachable from the console. With `setAuthorizer` (Node 24.10) the reading is replaced by SQLite's own decision per action, which covers that case too; the engine is written so that the guard is one function (`guard` in `worker.ts`).
- **Record identity** depends on the table, and the record id says which kind it is:
  - `INTEGER PRIMARY KEY` (the column *is* the rowid): the rowid.
  - `WITHOUT ROWID`, or a rowid table whose primary key has no nullable column: the key's values, each with its storage class (so `1` and `'1'` are different keys, as they are for SQLite).
  - Any other rowid table, a table without a key or with a key that allows NULL (SQLite does, outside `WITHOUT ROWID` and `STRICT`): the **rowid and a fingerprint** of the record as it was read (`rowid = ? AND bma_fingerprint(columns…) = ?`; the function is registered by the engine on each connection, SHA-256 over the typed values). The rowid makes the address exact, which values alone cannot (two equal rows are two records); the fingerprint is why it is safe, because a rowid without `AUTOINCREMENT` is given again after a delete and all of them are renumbered by `VACUUM`: an id whose record changed or went matches nothing and the change is a `conflict`.
  - Views and virtual tables: no identity; browsed only. `keyColumns` is empty for the third kind and `edit.keyless` is declared.
- **Loose typing.** A column has an affinity, a value has a storage class, and outside `STRICT` tables any column takes any class. The type catalogue lists what people declare (`INTEGER`, `REAL`, `NUMERIC`, `TEXT`, `BLOB`, `BOOLEAN`, `DATE`, `TIME`, `DATETIME`, `JSON`, `ANY`); a column's declared type is shown as written and its representation follows SQLite's affinity rules. A cell whose storage class is the one its column's type expects is plain; any other is a `TaggedCell` with the class as its tag (`integer`, `real`, `text`; a blob is always a `BinaryCell`, NULL is null), so the grid shows `'abc'` in an `INTEGER` column as text and not as a wrong number (`TypeInfo.valueTags`). Writing: plain text is bound as text and the column's affinity converts it, exactly as `INSERT … VALUES ('12')` would; a tagged cell is bound as that class, so a text `'12'` can be put in an `INTEGER` column of a non-strict table on purpose. Nothing SQLite accepts is refused by the engine; a `STRICT` table's refusal (`SQLITE_CONSTRAINT_DATATYPE`) is `invalid-value`.
- **Numbers.** Integers are read as BigInt and travel as decimal text, so every 64-bit value is exact (`9223372036854775807` reads back as itself). Reals are printed with the shortest text that reads back to the same double, with `.0` on a whole number so that a real is told from an integer; `Inf` and `-Inf` as SQLite writes them.
- **Changes.** A change set runs inside a savepoint (so it nests in a transaction the session has open) and is undone as a whole when a change fails. Values are bound, never written into the text. `RETURNING` reads the new record's identity and the record back. An update or delete that matches nothing is `conflict`. `foreign_keys` is on for every connection unless the server's settings say otherwise (SQLite's own default is off, for compatibility with files from before 3.6.19).
- **Busy and WAL.** `busy_timeout` (5000 ms unless set) is how long SQLite waits for another connection's lock; when it runs out the error is kind **`busy`** (`SQLITE_BUSY`, `SQLITE_LOCKED` and their extended codes), nothing was changed and the request can be repeated. A file in WAL mode is opened like any other: its `-wal` and `-shm` files are created next to it, which is why a directory that cannot be written makes the database read-only; a WAL database on read-only media opens only if its `-shm` file is there or the WAL is empty, which is SQLite's rule. The journal mode is never changed by the engine.
- **Catalogue.** Tables, views, virtual tables and their columns from `pragma_table_list` and `pragma_table_xinfo` (generated columns included, hidden ones of virtual tables not), indexes from `pragma_index_list`/`index_xinfo` (expression and partial indexes, with the origin: created, `UNIQUE`, primary key), foreign keys from `pragma_foreign_key_list`, triggers from `sqlite_schema`. What no PRAGMA reports is read from the stored `CREATE` text by `sqlite-sql` (`parseCreateTable`): `CHECK` constraints, the expression of a generated column, `AUTOINCREMENT`, whether a foreign key is `DEFERRABLE INITIALLY DEFERRED`. `WITHOUT ROWID` and `STRICT` are options of the table. `sqlite_%` tables and the shadow tables of virtual tables are hidden unless `show_system_objects`. There are no row estimates (SQLite keeps none without `ANALYZE`) and no comments.
- **Pages.** The Structure page of a table shows each column's declared type with its affinity (`FieldDescription.native.affinity`), the primary key with the indexes when it is no index (an `INTEGER PRIMARY KEY` is the rowid), a partial index's condition (`native.predicate`) and an expression index's terms as written (`native.terms`, read by `indexTerms` of `sqlite-sql`), and under Details `WITHOUT ROWID`, `STRICT`, virtual, `AUTOINCREMENT` and how a record is addressed. `Catalog.summary` answers a database with the file (its real path, size, whether it can be written) and its header (page size and count, free pages, journal mode, encoding, `user_version`, `application_id`, auto-vacuum), shown by the database's Info tab. Views and virtual tables are browsed only: neither has `insert`, and a change to a virtual table is refused by the data port too.
- **Forms and the table rebuild** (`src/server/ddl/`, revision 6). The `ddl` port has tables (columns with declared type, NOT NULL, default, collation, CHECK, primary key with AUTOINCREMENT, unique, generated columns; `STRICT`, `WITHOUT ROWID`), table constraints as objects of their own (primary key, unique, check, foreign key with its actions and `DEFERRABLE`), indexes (unique, partial, on expressions), views and triggers.
  - *Read, not regenerated.* `sqlite-sql/src/tabledef.ts` reads the stored `CREATE TABLE` into its columns and constraints with the text of each as written. A change replaces the pieces it touches and leaves the rest as typed, comments in column definitions included. A constraint without a name is listed under one made from the table and its columns (`orders_customer_id_fkey`); it stays unnamed unless the form gives it a name.
  - *ALTER where SQLite has it.* A table renamed, a column renamed, a column added (when SQLite can add it: no key, not stored-generated, a constant default where NOT NULL), a column dropped (when no index, constraint, CHECK or generated column mentions it). A dropped column runs inside `BEGIN … COMMIT` so that what it breaks is found before it is committed.
  - *The rebuild otherwise*, as [SQLite documents it](https://www.sqlite.org/lang_altertable.html#otheralter): `PRAGMA foreign_keys = OFF` (when it was on; it is a no-op inside a transaction, so it goes first), `BEGIN`, `PRAGMA legacy_alter_table = ON` (without it the rename fails when a view names the table), `CREATE TABLE bma_new_<name>`, `INSERT … SELECT` of the columns that stay (with the rowid, where the table has one that is not a column), the `sqlite_sequence` row of an AUTOINCREMENT table carried over, `DROP TABLE`, `ALTER TABLE … RENAME TO`, the indexes and triggers created again from their stored text (an index on a dropped column goes with it), column and table renames, `PRAGMA foreign_key_check`, `COMMIT`, and the two settings put back. The whole script is what the preview shows.
  - *What is checked before COMMIT* (`run.ts`): `foreign_key_check` answers with rows, not an error, so its rows are compared with those from before the change; and every view and every table's triggers are compiled (`EXPLAIN`, which runs nothing) before and after. A reference, view or trigger the change broke rolls everything back, and the error names it and ends "Nothing was changed." The settings are put back whatever happens, and a script that is a transaction of its own is refused inside the one a console tab has open.
  - *Copies* (`copy.ts`): the table's own statement under the new name, its records with their rowids, its indexes under names of their own, its triggers when asked, without its foreign keys when asked. Into **another file**: the target is named by its name in the server's rules, resolved for the person of the session, and refused before anything is attached unless that person may change it; the attach itself goes through the same rule-checked path as an `ATTACH` typed on the SQL page, so a name no rule has, a path or a URI is none. Records that go there with references are copied with `foreign_keys` off and checked before COMMIT against the tables of that file.
  - *Who may.* A connection to a file the person may not change has none of `structure.*`, `ddl.preview`, `edit.findReplace` (`capabilities.ts`), the port refuses every member that writes or plans (`writable`, kind `permission`), and the connection itself is one SQLite opened read-only.
  - *Normalization* uses the same pieces: the new table is created with the key's declared types, the moved columns are dropped in place or by a rebuild, in one transaction. *Find and replace* is `replace()` for a literal and the functions `bma_regexp`/`bma_regexp_replace` the connection process registers for a regular expression; only values whose storage class is text are touched.
- **Definitions** are the text SQLite stored (`sqlite_schema.sql`), which is the statement as it was typed, with its comments: a table with its indexes and triggers, a schema in the order its objects were created. Nothing is regenerated, so the definition of a schema loaded into an empty database gives the same schema.
- **SQL as text.** `split` cuts at semicolons with SQLite's own rule for when a statement is complete: `CREATE TRIGGER … BEGIN … END` is one statement whatever semicolons its body has, and `CASE … END` inside it does not end it. `packages/sqlite-sql/test/differential.test.ts` compares it with what the `sqlite3` shell ran for a recorded corpus (`test/fixtures/cli-complete.json`, refreshed with `pnpm --filter @bettermyadmin/sqlite-sql cli:record`). Names are quoted with double quotes; string literals with single quotes (`double_quoted_strings` is off: `"x"` that is no column is an error instead of a string, as SQLite recommends). A row limit is an appended `LIMIT … OFFSET`; a query that has one, or a statement that is not a single `SELECT`/`VALUES`/`WITH`, is left alone.
- **Console.** Statements run one at a time on the session's connection, which is dedicated to the tab; `BEGIN`, `COMMIT`, `SAVEPOINT` are the user's and the transaction state is SQLite's (`sqlite3_get_autocommit`). Parameters are `?`. A connection that ran user SQL is closed when the session ends, not reused, so nothing a script left behind (temporary tables, PRAGMAs, attached databases) reaches another session.
- **Query page.** The shared console (`features/engine/SqlConsolePage.tsx`) with the `sql-sqlite` editor pack: keywords from `sqlite-sql`, the built-in functions, PRAGMA names after `PRAGMA` (also behind a schema: `PRAGMA main.`), and the objects of every schema of the tab's session (`main`, `temp`, attached). What the engine refuses (`ATTACH` of anything but a database of the server, `VACUUM … INTO`, the directory PRAGMAs, `load_extension()`) is an error of kind `permission` under its statement with the engine's sentence of what is accepted. A `busy` error says "The database is busy (locked by another connection); try again." above SQLite's own message and has **Try again**, which runs the statement that failed and, when the script stopped there, the statements after it; the error boxes of the grid, the insert form and the browse page have the same line and button. Stop: while a statement runs the page says what stopping can cost; with a transaction open it asks first; after a stop that ended the session it says that the session was reset, that the transaction was rolled back and that temporary tables, attached databases and settings are gone, and the next run starts a new session. A statement that ends between two of its rows is stopped without that cost and the page says nothing more than that it was cancelled.
- **Grid and insert form.** A value whose storage class is not what its column's type makes of values has a small mark with the class (`text` in an `INTEGER` column, `real`, `integer`, `blob`); a column without a type, and one of type `ANY`, marks what is not text. A BLOB column prefers no class, so text in it is shown as text without a mark. The cell editor opens on the class the value has and stores it as the class chosen under **Store as**; *automatic* sends plain text and lets the column's affinity decide, as `INSERT … VALUES ('12')` does. Bytes are typed as hexadecimal digits (up to 4096 bytes in the grid; a longer blob is shown and not typed). SQLite's own rules still apply to a chosen class: a `TEXT` column makes text of a number. A STRICT table has no choice except in its `ANY` columns, and its refusal is under the row. The column that is the rowid (`INTEGER PRIMARY KEY`) takes integers only. Integers are text from the file to the cell and back, so `9223372036854775807` is edited and found again as itself. A change that matched nothing (`stale`) is the row someone else changed, with **Reload the rows**. Views and virtual tables are read only.

**Known limits.**

| Limit | Why |
|---|---|
| Text that contains a NUL character is read up to the NUL | `node:sqlite` builds the string from a C string. The stored value is whole (`hex(col)`, `CAST(col AS BLOB)` show it) and a change that does not touch the column leaves it alone. |
| Between the check of a path and the open there is a moment | The device and inode are compared after the open and the connection is closed on a mismatch; a rule should not name a directory that untrusted local users can write, as for any server that opens files by path. |
| Windows is untested | The rules are written with `node:path` and `realpath`; drive letters, UNC paths and reserved device names have no tests. |
| A cancelled statement that was mid-step costs the session | See *Cancel*. |
| Editing a console result (`editableSource` answers null) | The connection already reports the table and column each result column comes from (`StatementSync.columns()`); what is missing is the rowid or key added to the query and `DataPort.identify`. To be done with the console page. |
| A deferred foreign key that fails when a change set is released | SQLite does not say which statement broke it. The set is undone as a whole and the error is on its last change. |
| Import and export, uploading and downloading database files | Their own track of 1.5.0. (Per-person file rights are done: see *Access* below.) |
| A copied table that refers to itself still names the source | The reference is copied as written. Rename the reference in the copy's form. |
| Triggers are copied as written | A trigger's body is the user's SQL; the table it fires on is renamed, what it names inside is not. Off by default in the copy's options. |
| A copy is offered from a file the person may change | The forms belong to the connection of the source. A copy out of a read-only file into a writable one is `ATTACH` and `INSERT … SELECT` on the SQL page of the target. |
| A table-level `PRIMARY KEY (…)` is a constraint of the table, not a tick on the column | The form shows what is written. Both are kept as they are through any change. |
| Find and replace by regular expression uses JavaScript's syntax (`$1` for a group) | SQLite has no `regexp_replace`; the engine registers its own functions on the connection. |

**Registration.** `apps/server/src/engines/registry.ts` lists the engine and the configuration accepts `engine: 'sqlite'` with `sqlite_files`, `sqlite_directories` (records checked strictly by `packages/config`, then again by `files.ts`), `busy_timeout`, `foreign_keys`, `double_quoted_strings`, `login_server` and `single_user`.

**Access.** SQLite has no logins, so BetterMyAdmin supplies both halves: its login says who the person is, and each file entry says what that person may do (after Datasette's `allow` blocks; like Adminer it opens nothing for an unchecked login, like CloudBeaver nothing a configuration does not name).

- *The login must name a person*, or the configuration is refused at startup (`accessIssues` in `packages/config/src/resolve.ts`): `signon`; `cookie` or `http` with `login_server`, the number of a server with accounts whose login checks the name and password (`accountlessLogin` in `auth/cookie.ts`, used by `auth/http.ts`; the AllowDeny/AllowRoot rules of both servers apply, nothing of the password is kept); `config` only with `single_user: true` (one person uses this installation; the configured `user` is the person). `cookie` (the default) without `login_server`, `http` without it, and `config` alone are refused. `checkRules` skips `AllowNoPassword` for such an engine.
- *The person.* `ServerEngines.openRequest` gives an engine with `authentication: 'none'` an `OpenRequest.person`: the login's user, and the e-mail address and groups a sign-on vouched for. A `SignonPage` makes no database login for such a server (`PageServer.accounts: false` in `signon-provisioning.ts`): the person's e-mail address (else the subject) is the user, and the cookie carries `BMA_signon_email` / `BMA_signon_groups`, which `auth/signon.ts` reads into `Credentials.person` and `storeLogin` keeps with the login. A changed set of groups is a new login.
- *The rules.* Every `sqlite_files` / `sqlite_directories` record takes `allow: { open, write }`, each a name or a list: `*`, `group:<name>`, an e-mail address (case-insensitive) or a user name (exact). `rulesForPerson` in `files.ts` turns the configured rules into the person's: a record whose lists both miss them is marked hidden (its name finds nothing and none of the files it governs is listed or opened, "not found" as for PostgreSQL objects a role cannot use); a record without a `write` grant for them is read-only whatever `read_only` says; no person, no rules.
- *The most specific record decides.* A name finds a file through the first record that names it (file records, then directories in order), and then `governingRule` decides by the file's real path: a file record whose real path it is, else the directory record with the deepest real directory that could list it (extension, `recursive`, depth). Hidden records stay in the person's rules for that reason: a hidden file or subdirectory record keeps its files out of an open directory around it, and the deciding record's `read_only` and `write` apply whichever name opened or attached the file. Listing names each file once, under its deciding record. Two records of one kind for the same path (compared as written, without `//`, `/./` and a trailing `/`) are refused at startup (`repeatedSqlitePaths` in `resolve.ts`, and `readFileSettings`); two at the same level found only by real path (a directory and a link to it, two file records through links) leave the file refused. A file record that is itself a symbolic link opens nothing and governs nothing. Without `open`, everyone signed in may open a record; without `write`, nobody may change it.
- *Checked on every request.* The connector derives the person's rules on every `open` (also of a kept connection: the idle key includes the person, and the name is resolved again), the connection process resolves the name again with those rules and opens a file the person may not write read-only, the catalogue lists and summarises through the session's rules, and the data port refuses a change to a read-only plan. A sign-on's `PMA_single_signon_cfgupdate` cannot change `sqlite_files` or `sqlite_directories` (`withoutFileRules` in the registry).
- In the container image, `BMA_SQLITE_DIRECTORY` adds a server over a mounted directory; `BMA_SQLITE_AUTH` is required (`signon`; `cookie`/`http` checked by server 1 or `BMA_SQLITE_LOGIN_SERVER`; `config` with `BMA_SQLITE_SINGLE_USER=1`), and the files are read-only unless `BMA_SQLITE_WRITABLE=1`, which grants writing to everyone signed in (`packages/config/src/docker-env.ts`).

The user documentation is `docs-site/sqlite.rst`.

Tests: unit tests of both packages are in the `unit` project (`pnpm test`). The tests against database files are `packages/engine-sqlite/test/db/*.dbtest.ts`, run by `pnpm test:sqlite`; they need no container (each file works in a temporary directory of its own): the conformance suite with no listed violation, the file rules (traversal, absolute names, symbolic links out of and inside a root, special files, `file:` names, `ATTACH`, `VACUUM INTO`, `load_extension`, read-only rules), the people rules (a hidden entry, a reader of a writable file, a group's write grant, a request without a person, a kept connection not handed to another person; a file record or a directory inside an open directory, through the directory's name, a link and `ATTACH`, and a read-only record inside a writable directory), busy and WAL, identity on every kind of table, storage classes and 64-bit integers, `STRICT` and `WITHOUT ROWID` tables, generated columns, transactions, pooling and cancel, the catalogue and definitions (compared with the `sqlite3` shell's `.schema` when one is installed). The browser tests of the query page and the grid are `tests/e2e/sqlite/console.sqspec.ts` and `grid.sqspec.ts` (`pnpm exec playwright test -c tests/e2e/sqlite/playwright.console.config.ts`, after a web build): the built SPA on the real server over database files each spec writes for itself, on a port of its own (8173).

## Borrowing and licences

BetterMyAdmin is GPL-2.0-only. Code and runtime dependencies must be under MIT, BSD, ISC, the PostgreSQL Licence or similar; Apache-2.0 and GPL-3.0 code can be neither copied nor linked. `pnpm licenses:check` enforces it for dependencies.

| Source | Licence | Use |
|---|---|---|
| pgAdmin 4: catalogue queries, DDL templates, RESQL test scenarios | PostgreSQL Licence | Borrow, with the notice kept |
| PostgreSQL itself (`psql`'s `\d` queries, pg_dump's ordering, the regression SQL) | PostgreSQL Licence | Borrow, with the notice kept |
| Adminer (`pgsql.inc.php`) | Apache-2.0 or GPL-2.0-only | Borrow under its GPL-2.0-only option |
| DbGate, Beekeeper Studio (GPL-3.0), DBeaver, CloudBeaver (Apache-2.0) | | Ideas only; no code |
| `pg`, `pg-cursor`, `pg-query-stream`, `pg-copy-streams`, `libpg-query` (tests) | MIT (libpg_query core: BSD-3-Clause) | Dependencies; transitive licences are checked by `licenses:check` when added |
| `tedious` | MIT | Dependency of `engine-mssql`, pinned and patched ([notes](#sql-server-engine-notes)). Its Azure sign-in packages (`@azure/identity`, `@azure/keyvault-keys`, whose dependencies include Apache-2.0 packages) are replaced by stubs in this workspace (`packages/azure-identity`, `packages/azure-keyvault-keys`), so nothing of them is installed. |
| `mongodb`, `bson` | Apache-2.0 | Cannot be linked into the server |

Rules for borrowed files:

1. With the first borrowed file, `LICENSES/PostgreSQL.txt` is added with pgAdmin's and PostgreSQL's copyright lines, the permission paragraph and both disclaimer paragraphs verbatim, and `NOTICE` gets a section for each source, as it has for the knowledge base and DOMPurify.
2. pgAdmin's `.sql` files carry no header, so provenance is ours to record: each directory holding borrowed or derived files has a `PROVENANCE.md` naming the upstream path and commit. A template translated to TypeScript is still derived and stays listed.
3. A borrowed query is read before it is used. One of pgAdmin's dashboard templates (`locks.sql`) returns `virtualxid` under the name `transactionid` because of a missing comma.
4. The compatibility of the PostgreSQL Licence with GPL version 2 follows from the licence's text (it is a short permissive licence of the MIT/BSD family). It is confirmed against the FSF's licence list before the first borrowed file is merged ([open decision 1](#open-decisions)).

**MongoDB.** Its Node.js driver and BSON library are Apache-2.0, which the FSF does not consider compatible with GPL version 2, and no maintained driver under a permissive licence was found. A MongoDB engine therefore runs as a separate program (a bridge) that embeds the driver and speaks the engine ports as JSON over a local socket; the GPL server contains only the client side of that protocol. This is why principle 8 exists. Connecting to an SSPL-licensed MongoDB server does not affect the tool's licence. The spike of this bridge, with what it found in the interfaces and the licence questions a lawyer has to answer, is in [Document engine spike](20-document-engine-spike.md).

## Convention rules

`pnpm conventions:check` (`tools/conventions`) keeps the boundary from eroding:

- **`server/driver-import`** (in force). A database driver is imported only by its engine's connection layer: `mysql2` only under `packages/engine-mysql/src/server/`; `pg` and its companion packages (`pg-cursor`, `pg-query-stream`, `pg-copy-streams`, `pg-pool`, `pg-protocol`, `pg-types`) only under `packages/engine-postgresql/`, `packages/pg-ddl/` and `packages/pg-dump/`; `tedious` only under `packages/engine-mssql/src/server/`; `node:sqlite` only under `packages/engine-sqlite/src/server/` and in the two stores the application keeps for itself (`apps/server/src/session/store.ts`, `packages/metadata/src/sqlite-driver.ts`). Tests are exempt. Its allow-list is empty: the three `mysql2` imports that existed (`server-admin/context.ts`, `server-admin/replication.ts`, `setup/service.ts`) now go through `openStandalone` and `testConnection` of the connection layer (`connection/standalone.ts`). The allowed directory was `apps/server/src/db/` until the connection layer moved into the engine package.
- **`engine/no-foreign-sql-packages`** (in force). The packages that know one engine's SQL are imported only by that engine's code: `sql-gen`, `sql-lexer`, `mysql-types` and `kbs` by MySQL's, `pg-sql` and `pg-ddl` by `engine-postgresql` and each other, `mssql-sql` by `engine-mssql`, `sqlite-sql` by `engine-sqlite` (and each engine's dialect file of the SQL editor). The owners are a list in the rule (`SQL_PACKAGE_OWNERS` in `tools/conventions/src/rules.ts`), not allow-list entries: for MySQL it is `engine-mysql`, the four packages themselves, the page-service directories that are ports of phpMyAdmin's controllers (`browse`, `database`, `db`, `export`, `import`, `insert-edit`, `metadata`, `navigation`, `pmadb`, `privileges`, `query`, `server-admin`, `table`), `packages/export` and `packages/metadata`, and the single files in otherwise neutral places that imported them when the rule was written (three route modules, four `shell` files, two `preferences` files, two `util` files, `agent/service.ts`, four `packages/import` files, one `graph-export` file and six web files). **Code meant to work for every engine is never added to that list**: it asks the engine's `sqlLanguage`, `catalog` or `types` instead. An entry is deleted when phase 1 has moved its directory behind the ports. Type-only imports count, because the dependency on the engine's model is the same.
- **`engine/descriptor-is-browser-safe`** (in force). The half of an engine package that the web app bundles loads no `node:` module (or a built-in by its bare name), no database driver, and not a server half: neither its own `src/server/` nor another engine package's server entry point. The browser half is everything reachable through relative imports from `src/descriptor/` (or, in `engine-api`, from `src/index.ts`, whose server half is `src/server.ts`). `import type` is not followed and not flagged: it is erased before bundling.
- **`engine/no-flavour-checks`** (in force for `apps/server/src`, outside `engines/`). The server makes no decision on a flavour or a version itself: a flavour flag (`isMariaDb`, `isPercona`, …) used as a condition, a comparison with `'mariadb'` or `'percona'`, and a version compared with a version number are violations; a value that is only passed on is not. What the server asks instead is in `engine-mysql`: `mysqlCapabilitiesOf(serverInfo).has(key)` for a product feature (`accounts.locking`, `accounts.authPlugins`, `accounts.activeRoles`, `activity.progress`, `storageEngines.disabled`), and `mysqlDialectFact(serverInfo, fact)` for a difference in the SQL a server accepts or answers (`server/dialect-facts.ts`: window functions, spatial function names, collation catalogue, …), which is not a capability and never reaches the client. Each key and fact carries the bounds of the comparison it replaced, and `packages/engine-mysql/test/flavour-equivalence.test.ts` proves the two equal over every flavour around every version boundary. Six files remain allow-listed (57 sites): the account statements of `privileges/privileges.ts`, `shell/password.ts` and `server-admin/replica-user.ts`, which move as a whole with the MySQL accounts port, and manual links and the server type label (`server-admin/context.ts`, `navigation/service.ts`, `shell/home.ts`), which become descriptor data. The web app and the other packages are not covered yet.
- **`web/no-engine-sql`** (in force for `apps/web/src/features/engine/` and `apps/web/src/lib/engine/`). The neutral pages build no SQL text and compare no query language. A string or template that holds a statement (`SELECT`, `CALL`, `REFRESH`, … at its start or after a line break, a `;` or a `(`), or that names an engine's catalogue (`pg_catalog.…`, `information_schema.…`, a `pg_…(` function), is a violation; so is a language id (`'sql:postgresql'`) anywhere but the fallback in `lib/engine/language.ts`. What a page shows of an object comes from `objects/facts`, `objects/properties`, the container description and the scope; a statement it hands to the query page is written by the server (`objects/statement`, `objects/definition`, a preview route). Tests are exempt. Its allow-list is empty.
- **`contracts/no-sql-predicates`** (phase 2). No new contract field named `where`, `whereClause` or `sql` that the client sends.

## Phases

Each phase ends with the listed exit criterion and with every existing suite green: lint, typecheck, `conventions:check`, `parity:check`, unit, integration on the MySQL and MariaDB matrix, parity on both targets, UI parity and the browser suite.

| Phase | Scope | Exit criterion |
|---|---|---|
| **0. Guard rails** (done) | This document; `Servers[i].engine`; `server/driver-import` | Suites green; the three driver imports recorded |
| **1. Extract the MySQL engine** | `packages/engine-api` and `packages/engine-mysql`; `db/*` behind `Connector` and `Session` (no `conn.raw` outside the engine, the three stray driver imports gone); `Catalog` over `TableReader`/`NavDbi`; `sqlLanguage` over `sql-lexer`; `EngineError`; `capabilities()` replacing flavour checks directory by directory; the `provisioning` port and the sign-on helper; the conformance suite, passing on MySQL and MariaDB | No behaviour change: parity baselines unchanged, statement logs identical |
| **2. Neutral contracts** | `ObjectRef` in contracts, API client and local store; `ColumnMeta`, `ResultItem`; `RecordId` and `ChangeSet` replacing `where`/`whereSig`; tab and node kinds as registered strings; `query` fields; `ServerScope.caps`. **A throwaway document engine** (in-memory or against a Mongo-compatible test server, not shipped) implements `Catalog`, `DataPort` and `ChangeSet`, and the interfaces are corrected by what it finds | Same gates; no predicate text crosses the API; the spike's findings are recorded here and the interfaces are declared version 1 |
| **3. PostgreSQL, reading** | `engine-postgresql`: login, pools per database, the tree with schemas, browse with filters and sort, SQL console with a sticky session, several results and cancel, structure view, object definitions, the data-format exports, `engine: 'postgresql'` accepted; released as a beta behind the directive | Conformance suite and oracles O1, O3, O4, O5 on PostgreSQL 15 to 19 |
| **4. PostgreSQL, writing** | Grid and form editing; database and schema lifecycle (create, rename, drop, owner, comment, encoding and locale, per-database parameters, default privileges); DDL with SQL preview for tables, columns, indexes, constraints (exclusion constraints included), sequences, views, materialised views, functions, triggers, enum, composite and range types, domains and their constraints; table options (storage and autovacuum parameters, tablespace, access method, unlogged, replica identity, inheritance); SQL dump export and import over COPY, CSV import over `COPY FROM STDIN`, the server-level dump (roles, tablespaces, database settings, all databases) and large objects; roles, memberships and grants; activity with prepared transactions, settings, maintenance; sign-on provisioning | Oracle O2 round trips; the type-fidelity matrix; RESQL fixtures for the covered kinds |
| **5. PostgreSQL, depth** | Extensions first and in full (installed and available versions, install, update, drop, relocate; member objects marked in the tree and protected from drop; extension types in the type catalogue); row-level security policies, partitions, publications and subscriptions, `pg_stat_statements`, visual EXPLAIN, dependencies; foreign data wrappers, servers, user mappings and foreign-table editing; rules, event triggers, extended statistics and collations with forms, aggregates, casts, languages and full-text search objects read-only; tablespaces; replication actions (slots, restore points, pause and resume replay, promote); LISTEN / NOTIFY and the server log; grants on many objects at once and per-object statistics; a PostgreSQL advisor rule set; PostGIS in the GIS pages, pgvector display, `pg_cron` jobs; designer, knowledge graph and suggested relations on PostgreSQL; non-superuser and connection-pooler configurations; schema diff last | A non-superuser run has no hard permission failures |
| **6. Document engine** | The out-of-process engine bridge and a MongoDB engine | Conformance suite with document capabilities |

Phase 1 is the largest and changes nothing a user can see. Its order follows the cost of each area: the connection layer, navigation, browse, the query pipeline, table and database services, then the export and import adapters. The MySQL-only directories move last and without being rewritten.

### Phase 1 progress

**Connection layer (done).**

- `packages/engine-mysql` exists with its two halves. The descriptor half has the identity, the namespace levels, the query language and the static capabilities. The server half has `serverIdentity`, `since()`, `mysqlCapabilities`, `normaliseMysqlError`, `columnMeta` and `mysqlEngineCore`, which assembles the part of `Engine` that is built: `id`, `descriptor`, `connector` and `capabilities`.
- `apps/server/src/engines/registry.ts` (`ServerEngines`) is the selection point. Requests obtain their connection with `engines.conn(…)`, which opens a session through the engine's connector and hands the MySQL page services the `Conn` underneath; login probes with `connector.probe`, and query cancellation goes through `connector.cancel`.
- `connection/connector.ts` (in `packages/engine-mysql/src/server/`) implements `Connector` over `PoolManager`, and `connection/session.ts` implements `Session` over `Conn` (`execute` yields `ResultItem`s; a failed statement is an `error` item carrying an `EngineError`). `Conn` no longer exposes the driver connection: `conn.release()` and `conn.destroy()` replace `conn.raw.release()`, the export's row stream reads it through `coreOf` in `connection/stream.ts`, and a connection outside the pools is `openStandalone` or `testConnection` in `connection/standalone.ts`.
- `ServerScope` gained `engine`, `flavor`, `caps` and `namespaceLevels`, next to `isMariaDb` and `versionInt`, which stay until their readers are moved. `caps` holds the connection-scope keys the flavour and version decide; what the user's privileges decide is still in `capabilities` (`ServerCapabilities`).
- The `MYSQL_ERROR` envelope is unchanged. `EngineError` is produced by `connector.normaliseError` and by `Session.execute`, and nothing in the API answers with it yet.

**Connection layer in the engine package (done).**

- The files of `apps/server/src/db/` that touch the driver are in `packages/engine-mysql/src/server/connection/`: `pool-manager.ts` (pools, `connectionOptions`, `postConnect`), `connection.ts` (`Conn`), `control.ts`, `stream.ts`, `standalone.ts`, `budget.ts`, `field-meta.ts`, `mysqlnd-charsets.ts`, `statement-log.ts`, `query-hook.ts`, `connector.ts` and `session.ts`. The server imports them from `@bettermyadmin/engine-mysql`; there are no re-export files left in `db/`.
- `mysql2` is a dependency of `engine-mysql` and no longer of `apps/server` (its tests keep it as a development dependency). `server/driver-import` allows it only under `packages/engine-mysql/src/server/`.
- `MysqlHost` (`connection/host.ts`) is everything the layer takes from the application: `mysqlError` and `isMysqlError` (the `MYSQL_ERROR` envelope), `connectionErrorMessage`, `requestScope` and `abortBackground`. It is passed explicitly: `PoolManager(cfg, host)` gives it to every `Conn` and to the control links, and `openStandalone` and `setCharset` take it as a parameter. The application's one instance is `apps/server/src/engines/mysql-host.ts`.
- `apps/server/src/db/` keeps what is the application's own and driver-free: `request-scope.ts` and `background.ts`.

**Still MySQL-shaped in the connection layer**, to be removed by the later steps of this phase:

- `PoolManager` is still in `AppDeps` for the control user's link, `dropSession` at logout and the connection budget, and the application constructs it (`new PoolManager(cfg, mysqlHost)` in `main.ts`) and hands it to the registry; the engine package does not yet build its own pools from a server's settings.
- `ServerEngines.conn` returns `Conn`, and every MySQL page service still takes one (`selectDb`, `query`, `rows`, `value`).
- The login flow reads the driver's `errno` and network code for its messages and applies `MysqlMinVersion` itself (`auth/login.ts`).
- `server-admin/context.ts` calls `postConnect` on its standalone connection, and `export/dbi.ts` reads rows from the driver's event interface through `coreOf`.
- `MysqlError` in `http/errors.ts` is what `Conn` throws, made by `MysqlHost.mysqlError` because page services construct and test for the same class. The registry's engine type is `MysqlEngineCore`, not the whole `Engine`: `catalog`, `data` and `types` are required members of `Engine` and the MySQL package has none of them yet.

**SQL language (adapter added, callers not moved).**

- `@bettermyadmin/engine-mysql/language` (`src/language/`, also re-exported by the server half) has two layers. `mysqlLanguage({ versionInt, isMariaDb, sqlMode })` is the dialect of one server: `split`, `analyse`, `appendsLimit`, `withLimit`, `format`, `lint`, `quoteIdentifier` and `quoteLiteral` return exactly what `splitSql`, `parseAnalyze`, `Sql::isAppendLimitClause`, `replaceClause`, `formatSql`, `lintQuery`, `backquote` and `quoteString` return, with the parser context and `NO_BACKSLASH_ESCAPES` taken from the settings. `mysqlSqlLanguagePort(languageOf)` is `SqlLanguagePort` on top of it.
- `query/pipeline.ts`, the `/sql/lint` and `/sql/format` routes and the web lint worker still call `sql-lexer` directly. They move to the dialect when `SqlLanguagePort` can carry what they read; until then the unit tests of the adapter hold the two to the same results on a corpus of statements and scripts.
- [Revision 1](#interface-revisions) made the port carry what was missing: the sql_mode and the server index come from the session (`settings.sqlMode`, `server.index`; `connection/session.ts` supplies them), `split` takes a starting delimiter, `format` the session and `singleLine`, `lint` the editor type and the translated too-long message, and `classify` answers `reloads` and `target` from `parseAnalyze`. Lint messages are plain text with `near` apart (the dialect layer still returns phpMyAdmin's HTML, which the `/sql/lint` route compares). `rewrite` replaces the ORDER BY clause as the grid's sorting does. `compileFilter` waits for the MySQL type catalogue.

**Web app (groundwork done, MySQL output unchanged).**

- **Addresses.** `apps/web/src/lib/engine/ref.ts` has the two encoders of an `ObjectRef`: `refPath` (API path) and `refHref` (page address), and `refFromPathname` back. `dbPath` and `tablePath` in `lib/api.ts` call `refPath`; `DbRef` and `TableRef` gained an optional `schema`, and the query keys of a database gain `'schema', name` after the database when there is one. `navHref` takes an optional schema, `refNavHref(ref, route)` takes a ref, and `currentScope` reads the schema segment only for a server that has the level. `useObjectRef()` and `useScopeParams().schema` are in `features/shell/scope.ts`. A MySQL ref gives byte for byte the former paths (`lib/api-paths.test.ts`, `lib/engine/ref.test.ts`).
- **Routes.** `/s/$server/db/$db/schema/$schema` (index, `structure`, splat) and `…/schema/$schema/t/$table` (index, `structure`, splat) exist. On a server without a schema level they render what the address rendered before: the database's tab bar and the not-found page.
- **Capabilities.** `capsOf(scope)`, `useCaps(server)` and `useEngineInfo(server)` (`lib/engine/caps.ts`, `features/shell/scope.ts`). None of the web app's remaining reads of `isMariaDb` and `versionInt` is a capability: they choose the manual a link points to (MySQL or MariaDB, and its version), set up the MySQL parser of the lint worker, or are fields of MySQL-only payloads (the process list's progress column, the privilege descriptions). They stay with the MySQL pages. The keys that would be needed to remove them are not product features and are not added: a `docs` entry in the engine descriptor (manual base URL per flavour and version) is the replacement for the link sites.
- **Tabs.** `features/shell/tabs.ts` is a registry per level (`server`, `database`, `schema`, `table`) seeded with phpMyAdmin's tables; `registerTab(level, key, def)` adds an engine's tab, `tabItems` builds a bar from the keys the server sent and leaves out a key without a page. A schema shows a database's pages unless a tab is registered for schemas. `tab-items.test.tsx` compares the registry's bars with the former builder's for MySQL and MariaDB key sets.
- **Tree.** `features/navigation/engine/` renders `TreeNode`s one level per request (`model.ts` is the pure part: rows, the address of a node, paging). `NavigationPanel` keeps the phpMyAdmin-ported tree for MySQL and mounts the generic one for any other engine; it knows the engine from the scope payload, before that from the server list. The server selector names each server's engine when the configured servers are of more than one.
- **Editor.** `features/sql/editor/language.ts` defines `EditorDialect` (CodeMirror dialect, identifier quoting, statement splitting, manual links). MySQL is in the editor chunk and set up as before; PostgreSQL is a chunk loaded on demand, built from CodeMirror's lexical options and the keyword list of `packages/pg-sql`. `SqlEditor` takes `language`; the SQL page and the console pass the server's. The lint gutter and the manual links run for MySQL only.
- **Grid.** `lib/engine/grid.ts` reads `ColumnMeta` and `Cell` envelopes: alignment and editor per column from the representation; text, kind and truncation per cell; tabular pages and documents. `toGridCell` gives the `GridCell` the MySQL cell renderer draws.
- **Neutral pages.** See [the first PostgreSQL pages](#the-first-postgresql-pages) below.

#### The first PostgreSQL pages

The pages of a server that the scope marks with a `neutral` block are in `apps/web/src/features/engine/`, joined to the contracts of [Engine-neutral API](05-api-reference.md#engine-neutral-api-experimental). They are one lazy chunk (`EnginePages`); a MySQL or MariaDB server never loads it.

**How the shell decides.** `useNeutralServer(server)` (`features/shell/scope.ts`) reads the server list of the session state, which is in the query cache before the shell mounts: an entry with `engine` is a neutral server. `ShellLayout` then renders `EnginePages` in the page area instead of the route outlet, so no page ported from phpMyAdmin mounts and none of its requests is made. Decisions inside the pages go by capability or by what the payload offers (`description.features`, `neutral.definitions`, `caps`), never by the engine's id.

| Shell part | On a neutral server |
|---|---|
| Command palette, shortcut layer, configuration-storage banner, drag-and-drop import, console | not mounted (their routes are MySQL's) |
| User menu | the connection's user (`neutral.user`), the colour mode, Log out |
| Navigation header | home, log out, the BetterMyAdmin manual, reload; no MySQL manual link, no settings gear |
| Database and table scope requests, suggested-relations refresh | not made (`useDatabaseScope`, `useTableScope` and the database route's loader skip them) |
| Server tab bar | the keys the scope sends (`databases`, `sql`) |

**Dispatch.** `EnginePages` parses the address with `refFromPathname` and shows the tab bar of the level and the page. Tab bars below the server are computed in the client, because the neutral API has no database, schema or table scope: a namespace has Structure, SQL, Search and (innermost namespace, when `neutral.definitions`) Definition; a record container has Browse, Structure, SQL, Search, Insert and Definition as `ContainerDescription.features` allows. An address without a page shows "not available for this kind of database server" (`NotAvailable`).

**The kind of a container.** A page address has one segment for every record container (`t/<name>`), while the API path needs the kind (`tables/`, `views/`, `matviews/`, `foreign-tables/`). `useContainer` looks the name up among the namespace's containers (`tree` with `kinds` and `search`) and, finding nothing, asks each kind of `neutral.containers` in turn; the description's `ref` then carries the real kind for every later request.

| Page | File | What it does |
|---|---|---|
| Server home | `ServerHomePage.tsx` | server, type, version, user, query languages; the capabilities of the connection by area |
| Databases, a database, a schema | `ObjectListPage.tsx` | the children of the node from `tree`, one section per kind, name filter, paging by 500 |
| Structure | `ContainerStructurePage.tsx` | fields, indexes, references, referenced-by, checks, the row estimate, and the engine's `native` facts |
| Definition | `DefinitionPage.tsx` | `…/definition` with its options (drop, if-not-exists, owner, privileges, comments), highlighted, copy and download |
| Browse | `BrowsePage.tsx`, `RecordGrid.tsx` | see below |
| Insert | `InsertPage.tsx` | one line per field of `insert-form`: default / NULL / value, the type's functions and editor; stored through a change set with preview |
| SQL | `SqlConsolePage.tsx` | see below |

**Tree.** `features/navigation/engine/EngineTree.tsx` asks `tree` one level at a time (500 per page, "Show more"). The server returns a schema's objects as one list of mixed kinds; `buildEngineRows` groups such a level under a heading per kind with its count (`Tables 3`), closed until opened. Opening the page of an object opens its ancestors and the heading above it. The search box asks `search` inside the current database (the tree's `search` at server level) and lists the hits with their schema.

**Browse.** The page, the order and the filter are in the query string (`pos`, `limit`, `sort=-total,name`, `match`, `filter=<rows as JSON>`; `records.ts` parses and formats it), so a reload or a link shows the same rows. A click on a heading orders ascending, then descending, then not; Shift adds a column to the order. The filter builder offers, per column, the operators `types/describe` declares for its type; an operator with two operands or a list sends `values`. The count is the server's `auto` count, labelled exact or estimated; an estimate has "Count exactly", which calls `count` with `mode: 'exact'`. Values are asked cut at 200 characters (`truncate`); a cut, binary or JSON cell has a viewer that fetches the whole record through `record` (bytes as a hex dump, JSON indented).

**Editing.** A double click edits a cell (a choice for booleans and enumerations, text otherwise, NULL for a nullable column); a cut value is fetched whole first. "Add row" adds a line whose untouched cells take their defaults; ticked rows are deleted after a confirmation, at once. When an edit of a cell is written follows `$cfg['SaveCellsAtOnce']` (read from `useConfig()`, so the user's preference applies; `editsAreStaged` in `records.ts`), as in the grid of a MySQL server, on the Browse page and in an editable result of the SQL page alike:

- **Off, the default: a cell is saved as it is committed** (Enter, or leaving the editor with a changed value). The record's edited cells go as a change set of that one update (`buildRecordUpdate`), in one transaction, with the record's version where it has one. Saves go to the server one at a time in the order they were asked (`serialRunner`), each after the reload the one before it caused, so a save never carries the version or the identity of a row that is being replaced. While a row's save and the reload after it are under way (`aria-busy` on the grid and on the row) no edit starts on that row; other rows are edited meanwhile. A cell the server refused keeps the typed value: it stays marked (`data-pending`, `data-refused`), the refusal is under its row, and the row counts as unsaved, which brings the footer with Preview SQL, Discard and Save. It is saved again by committing a cell of the row (typing a value the server takes) or with Save, and given up with Discard. What one row holds is its own: the reload after another row's save keeps it as long as its record is still shown (`heldAfterReload`), and a change of page, order or filter keeps it under the same rule. A new row is not a cell of a record: it needs several values before it can be stored, so it waits for Save and stays through the reloads of saved cells.
- **On: nothing is written until Save.** The pending edits become one change set (`buildChanges`: updates, inserts, deletes), `changes/preview` shows its statements, and `changes` applies it; a new page of records starts clean.

A refusal comes back as `ok: false` with an error per change; the grid shows each under the row it belongs to, with the server's SQLSTATE, detail and hint. A row whose `id` is null has a lock and is not edited; a table without a key says that its rows are addressed by place and content. After a save that stored something the page reads its records again, and the grid waits for that (`aria-busy`, `onApplied` returns the reload): until the new records are there no cell is opened, so an edit is never started on a row that is about to be replaced and then thrown away with it.

**SQL.** The editor runs the server's language (`neutral.languages[0]`), completes from `…/completion`, and sends the whole script to `execute` with the page's `tab` when the connection has `query.session` (a `runId` otherwise). Each statement of the answer is a panel: its text, time, then its error (with a caret under a one-line statement), its notices, its message, or its rows in the same grid — editable when the server sent `editable`. The places of errors are marked in the editor (`SqlEditorHandle.markErrors`, CodeMirror diagnostics) from `scriptPosition`. "Continue after an error" sends `onError: 'continue'`. The transaction state of the session is shown after every run, with Commit and Rollback while one is open; Stop calls `execute/cancel`; leaving the page calls `execute/close`.

**Tests.** `apps/web/src/features/engine/records.test.ts`, `lib/engine/api.test.ts`, `features/navigation/engine/model.test.ts`; `tests/e2e/pg/` is the Playwright suite against a real PostgreSQL (`pnpm test:e2e:pg`; `BMA_PG_PORT`, default 5419; it creates and drops its own database, and a second server process has a MySQL entry and a PostgreSQL entry for the server choice).

**Not built yet** (each address says "not available"): Export, Import, Operations, Privileges and the administration pages; creating and altering objects; saved queries; uploading binary values. The second slice below adds Search, the pages of sequences, functions and types, the query history and paging of query results.

**What the client works around**, to be settled in the contracts. The rows that the server's later answers settled are gone from this table (the list of them is under [The client on the server's answers](#the-client-on-the-servers-answers)):

| Gap | Workaround |
|---|---|
| A table's columns, indexes and triggers come as one mixed list (`tree?grouped=1` groups a schema's objects only) | that one level is still grouped in the client, with counts of what is loaded |
| A container's API path needs its kind; a page address does not carry it | `useContainer` looks it up, then probes each kind |
| No sizes or row estimates in `tree`; no server encoding in the scope | the lists show names and comments only |
| `InsertFormField.nativeType` and `ColumnMeta.nativeType` are unqualified for a type of another schema | `types/describe` is asked in the container's schema |
| A login failure carries the SQLSTATE inside the message (`28P01: …`) and no `hint` | shown as sent |
| A change set answers a stored record as a list of values in the container's field order, while a result's columns are a selection of them | `mergeApplied` maps by `ColumnMeta.source.field` after asking the container's description for the order |
| The ported `/s/N/databases` route validates search parameters with defaults, which the router writes into the address | `lib/engine/neutralServers.ts`: the neutral pages mark their server, the route's `validateSearch` then returns none |
| Recent and favourite tables are a MySQL route keyed by `(db, table)` and stored in the configuration storage | not shown on a neutral server |

**What the server answers since** (`eng/pg-server-3`; every addition is a new member or a new route, nothing was renamed). Each row of the table above, and what the client can drop for it:

| Gap | Server side now | Client change it allows |
|---|---|---|
| No scope payload | `GET /servers/:s/scope?ref=`, `…/databases/:db[/schemas/:schema]/scope`, `…/<kind>s/:name/scope` → `EngineScope {ref, level, kind, label, tabs, features, facts}` | tab bars and breadcrumb facts of `features/engine` from the scope instead of computing them |
| Mixed tree list, no groups or counts | `tree?grouped=1`: below a namespace that groups its objects the nodes are groups (`kind: 'group'`, `group: {kinds, count}`), and `tree?parent=&kinds=` pages one group in the server | `features/navigation/engine/model.ts` drops its grouping; counts are whole |
| Generic icon words | `TreeNode.icon` is a key of `TREE_ICONS` (`@bettermyadmin/engine-api`), one per kind and group | `lib/engine/kinds.ts` maps `TREE_ICONS` keys only |
| No sizes, estimates, encoding | `tree?facts=1` → `TreeNode.facts` (`owner`, `comment`, `rows`, `bytes`, a database's `encoding` and `collation`); the same facts in a scope | list pages show them; the database list shows encoding and collation |
| Unqualified `nativeType` | a type outside `pg_catalog` and the schemas the server put on the path is printed qualified, and `typeRef` names it (`{schema, name}`) on `FieldDescription`, `InsertFormField` and `ColumnMeta` | no `types/describe` in the container's schema to find a type |
| Login failure parts | the error of `POST /api/auth/login` carries `engine`, `kind`, `serverMessage`, `sqlstate`, `detail`, `hint` (none of them under `hide_connection_errors`); `message` is unchanged | the login form shows the parts apart |
| Definitions | `definition?ref=` answers for functions, procedures, aggregates, window functions, enum, domain, range and composite types; a kind without a definition is `404 UNSUPPORTED` (`structure.definitions`), never a 500 | the object pages take every definition from the route |
| No description of sequences, routines, types, triggers, partitions, inheritance | `ContainerDescription.triggers`, `.partitioning`, `.inheritance`, `.storage`; `FieldDescription.identity`, `.generatedKind`, `.generationExpression`; `objects/kinds` lists `function`, `procedure` and `type` as read-only kinds and `objects/properties` answers their facts next to a sequence's | `features/engine/pgCatalog.ts` goes; the pages read the description and `objects/properties` |
| `execute` counts nothing | `execute {count: true}` → `total` (or `totalError`) on each paged statement; the engine writes the count (`QueryLanguagePort.countQuery`) | "Count rows" reads `total`; no statement is written in the client |
| A result cannot be saved whole | `POST databases/:db/export {kind: 'bulk', source: {query}, format: 'csv' or 'json'}` through the download ticket; `transfer/options.resultFormats` | an Export button on a result grid |
| Search finds names of relations only | `search` covers every kind, databases and partitions; `parts=1` adds columns, `comments=1` comments (`TreeNode.match: 'comment'`); `pos` and `more` page it | `ObjectSearchPage` offers both and pages |
| Recent and favourite objects | `GET marks`, `POST/DELETE marks/recent`, `POST/PUT marks/favorites` (`EngineMark {path, kind, label, icon}`); kept per server and login in the local store (`DataDir`) or else the session, never in the database server | the navigation shows both lists on a neutral server |
| Choosing another server under sign-on asks to log in | [One sign-on, several servers](#one-sign-on-several-servers) | one redirect in the API client |

Still open: `execute` takes no parameters (the catalog queries that needed them are gone with `pgCatalog.ts`); a change set's stored record is still in the container's field order.

#### The client on the server's answers

The web client was moved onto the rows above (`eng/pg-web-contracts`). `features/engine/pgCatalog.ts` is deleted and nothing under `features/engine` or `lib/engine` writes a statement or compares a query language any more (`web/no-engine-sql`, [Convention rules](#convention-rules)).

| Page | What it asks now | What went |
|---|---|---|
| API client | A `401 AUTH_REQUIRED` with `error.signon`, and a reload failure with `signon`, go to the sign-on address with the page as `returnParam` (`lib/signon.ts`); a second redirect to the same place within ten seconds is refused and the login page is shown | the "log in" prompt when a server under sign-on is chosen for the first time |
| Tab bars | `ServerScope.neutral.adminTabs`; `GET scope?ref=` → `EngineScope.tabs` for a database, a schema and a container | the tab lists computed from capabilities in `admin/tabs.ts` and `EnginePages.tsx` (they remain only as what is shown until the scope has answered) |
| Which pages serve a server | `ServerScope.mysqlPages` and `ServerListEntry.mysqlPages` (`usesNeutralPages` in `lib/engine/caps.ts`) | inferring the ported pages from the absence of `neutral` |
| Tree | `tree?grouped=1`: the server's headings with whole counts; a heading's children are paged with `kinds`; `TreeNode.icon`; a row's menu (its button or a right click) lists `TreeNode.actions` — Create under a heading, Change and Drop of an object — and opens the forms of the object lists | grouping a schema's objects in the client and counts of the loaded part; reaching create and drop only through the pages |
| Sequence, routine, type pages | `objects/properties` (a sequence), `objects/facts` (a routine with `args[].hasDefault`, a type) | the catalog queries through `execute` |
| Structure page | `ContainerDescription.triggers`, `.partitioning`, `.inheritance` | the same |
| Execute form, Refresh, the query page of a table | `POST [ns]/objects/statement {ref, action, values?}` → `EngineStatements`: `invoke` writes the call of a function or a procedure (`values` in the order of the input arguments, `{value}` or `{default: true}`), `refresh` the statement for a materialized view, `select` the query a table's query page starts with. Nothing is run | statements built in the browser (`callStatement`, `refreshMatviewStatement`, `starterQuery`) |
| Query page | `execute/keep-alive` every third of the shorter idle limit while the tab is visible and a transaction is open; a countdown from `idleExpiresAt` before an open transaction would be rolled back; `409 CONSOLE_EXPIRED` shown as "ended after being left alone"; `truncated` cells marked (`data-cut`, a tooltip, a note in the viewer) and not editable in a result; "Count rows" sends `count: true`; "export this result" sends `source.query` in a format of `resultFormats` | the counting query written in the client; the copies of a whole result made by running the query again page by page (kept only where the server offers no result format) |
| Privileges | `POST [db]/privileges {ref}` and the `target` of the report; `POST databases/:db/accounts/changes[/preview]` for grants, default privileges, reassign owned and drop owned (the role page runs the last two in the database chosen for its grants); `classes` of `accounts/default-privileges`; `changeKinds` against `allChangeKinds`: what the role may not do is not offered and the page says so once | the target built in the client; statements of a preview run through `execute`; the constant of default-privilege classes |
| Import | `fields` with `null` for a column of the file that is left out; `onConflict=skip` and the `skipped` count | "every column of the file needs a column of the table" |
| Browse | an estimated count carries the limit up to which the server counts exactly (`Count.exactLimit`) as its tooltip | — |

Not taken up by the client yet: `tree?facts=1` in the lists, `typeRef`, the parts of a login failure, `marks` (the navigation keeps its lists in the browser), `search` with `parts` and `comments`. On a MySQL server with `neutral_api` the scope still sends the neutral `tabs`; the client goes by `mysqlPages` and shows the ported pages.

**How PostgreSQL pages fit the shell.** The shell is the same: breadcrumb (with a Schema crumb), tab bars, the page area. Tabs whose concept is the same keep their key, label, icon and place: Browse, Structure, SQL, Insert. What differs: a schema level with its own tab bar between database and table; tree headings for sequences, functions, types, materialized views and foreign tables under each schema; a Definition tab.

#### The PostgreSQL pages, second slice

More pages over the routes the first slice used; no server route was added for them. Where a route for something does not exist yet, the page either reads the catalog through `execute` (the rows above) or is not built.

**Addresses.** An object that is no record container has its page below its namespace at `o/<kind>/<name>` (`objectHref`, `objectFromRest` in `lib/engine/ref.ts`): `/s/1/db/shop/schema/public/o/sequence/orders_id_seq`. The name is one encoded segment, because the catalog's name of a function carries its argument list (`add(a integer, b integer)`), which is what tells overloads apart. `nodeHref` links such a node of the tree, of an object list and of a search result; a kind that is a record container (`neutral.containers`) opens as one at that address too. A statement one page writes for another to run travels in the query page's address as `?sql=`; it is put in the editor and never run by itself.

| Page | File | What it does |
|---|---|---|
| Sequence | `ObjectPage.tsx` | type, start, increment, bounds, cache, cycle, owner, the column it belongs to, and the last value from `pg_sequences` (reading it takes no value); the definition from the neutral route |
| Function, procedure | `ObjectPage.tsx` | signature, language, volatility, strictness, parallel safety, security, owner, comment; the arguments; the stored body (highlighted for SQL and PL/pgSQL) and `CREATE OR REPLACE`; an Execute form |
| Type | `ObjectPage.tsx` | the sort of type and, by sort: enum labels in order, composite attributes, a domain's base type, default, nullability and constraints, a range's subtype, multirange type, collation and operator class |
| Search (database, schema) | `ObjectSearchPage.tsx` | `search` by a part of the name, narrowed to kinds; the text and the kinds are in the address (`?q=…&kinds=…`) |
| Search (record container) | `TableSearchPage.tsx`, `searchForm.ts` | query by example: per column the operators of its type from `types/describe`; the filled lines become the Browse page's `filter` in its address |

**Execute.** The form of a routine has one line per input argument (IN, INOUT, VARIADIC): a value, NULL, or "Default" to leave it out. `callStatement` writes `SELECT * FROM f(…)` or `CALL p(…)` with each value as a quoted constant cast to the argument's type, and by name (`"b" => …`) after an argument that was left out. The statement is shown as it will be sent and opens in the query page; nothing runs from the object page, so the query page's session, transaction state and Stop apply. A materialized view's Structure page has "Refresh…", which hands `REFRESH MATERIALIZED VIEW` to the query page the same way.

**Query results.** `ResultPanel.tsx` shows one statement of a run. A result the server ran with the request's limit (`paged`) and that only reads (`effect: 'read'`) is paged and re-ordered by sending that one statement again with `limit`, `offset` and `orderBy`; a statement that writes is never sent again, and two columns of one name cannot be ordered by. The panel says which rows it shows ("Rows 251 – 500"), and "Count rows" counts all of them. "Save as…" writes the rows as CSV (RFC 4180; NULL is an empty field, the empty string a quoted one) or JSON (an array of objects, values as the server's text) in the browser — "this page" from the rows held, "all rows" by sending the statement once more with the largest limit the contract allows (100 000) and saying so when the result is longer. "Copy rows" puts the page on the clipboard as tab-separated lines; Ctrl+C on a cell copies its value. (`resultExport.ts`, `results.ts`.)

**After a save.** With `edit.returning` the change set is sent with `returning: true` and the panel puts each stored record into its row (`mergeApplied`): cells of columns that come from the container are replaced, computed columns keep what they showed, deleted rows leave, and the row is addressed by the identity the server answered. The page, its order and the other results stay. Without the capability the statement alone is asked again when it can be paged; otherwise the earlier rule holds: the script is run again only when every statement of it reads.

**History.** The scripts run on a server and database are kept in the browser's `localStorage` (`history.ts`: 50 entries, newest first, a repeated script moves up, a script over 20 000 characters is not kept). A click puts a script back in the editor without running it; "Clear history" removes the list. Every access is guarded: without storage the page works and the list is empty.

**Structure.** Next to what `describe` gives, a PostgreSQL table shows its triggers (definition, function linked to its page, enabled or not), the partitions of a partitioned table with their bounds, and the tables it inherits from or that inherit from it (`readRelationExtras`). The engine's `native` facts are shown by what they are (`structureFacts.ts`): keys as words, byte counts as sizes, a reference (`partitionOf`) as a link, a multi-line text (a view's query) as highlighted code. The column list has a filter over name, type and comment and "Copy column names"; a column of a foreign key shows its target as a link, and "Referenced by" links back.

**Navigation.** The breadcrumb names the kind of a record container from its description ("Materialized view: order_totals") and has a crumb for an object page (`features/shell/neutralCrumb.ts`; it reads the query cache and asks nothing, and returns nothing on a MySQL or MariaDB server). The tree marks the object of an object page as current, and is one stop of the Tab order with the arrow keys, Home, End, Enter and Space of the ARIA tree pattern (`features/navigation/engine/keys.ts`). Recent and favourite tables are not on a neutral server: the existing implementation is a MySQL route over `(db, table)` pairs in the configuration storage. When a page changes what a tree level shows (a form made or renamed an object, a drop took one away), the tree reads again in place: the form or dialog notes the parent whose children changed (`lib/engine/treeChanges.ts`) and only the levels below that parent are asked again; a reload nothing was noted for reads every loaded level again. Either way what is open stays open.

**Tests.** `features/engine/secondSlice.test.ts`, `features/navigation/engine/keys.test.ts`, the object-page cases of `lib/engine/ref.test.ts`; `tests/e2e/pg/more.pgspec.ts` (12 tests, its own database). The catalog queries were run against PostgreSQL 15 and 19.

**Not in this slice.** Export and import, roles and privileges, activity, settings, status, maintenance, EXPLAIN, extensions and the lifecycle of databases and schemas wait for their server routes. Pages for aggregates, operators, foreign servers and other kinds the tree does not list; a type's CREATE statement; a trigger page of its own; editing a routine. A VARIADIC argument in the Execute form is one array constant (`VARIADIC '{2,3}'::integer[]`), not a list of values.
#### Administration, transfer and object pages

Export, Import, Operations, Privileges, user accounts and the server administration pages named under "Not built yet" above exist now. They are in four folders beside the first pages, each page a lazy chunk of its own behind `admin/pages.tsx` (`adminPage(level, target, rest)`), so opening Browse does not load them.

Their endpoints are one client, `lib/engine/admin.ts` (`adminApi`), beside the client of the first pages; its query keys (`adminKey`) are below the server's, so a logout or a reload of the server drops them.

| Folder | Pages |
|---|---|
| `admin/` | Status, Activity, Configuration, Replication, Operations (properties and maintenance), Explain |
| `accounts/` | User accounts, the page of one account, Privileges of an object, default privileges |
| `objects/` | the list, form, drop dialog and dependencies of any object kind the server describes |
| `transfer/` | Export, Import |

**Tabs.** `admin/tabs.ts` computes the tabs a level gets from the capabilities of the connection and the feature ports the scope names (`adminTabKeys(level, caps, ports)`); a tab whose meaning phpMyAdmin has keeps that key, label, icon and path.

| Level | Tabs added (key → path) | Shown when |
|---|---|---|
| Server | `status` → `status`; `engine-activity` → `activity`; `rights` → `privileges`; `engine-settings` → `configuration`; `replication` → `replication` | the port is offered and the capability held (`status`, `activity`, `accounts`, `settings`, `replication`) |
| Database, schema | `export`, `import`, `operation` → `operations`, `privileges`; a database also `engine-extensions` → `extensions` | `export`, `import`, `maintenance` or object kinds, `accounts` |
| Record container | `export`, `import`, `operation` → `operations`, `privileges` | the same |

Two more addresses have no tab: `…/explain` (reached from "Explain" beside Go on the SQL page, which carries the editor's text over) and `…/objects/<kind>` (the list of one object kind, reached from the strip above the Databases and Structure lists).

**One form for every object kind.** `objects/kinds` describes what can be created, altered and dropped below a node: properties with a type, the actions they apply to, create and drop options. `objects/forms.tsx` draws a field per property (`PropertyForm`), `objects/model.ts` turns the form into the change the server takes (`buildChange`: only what differs from the object's properties, a rename as its own step), and `ObjectActions.tsx` holds the editor, the drop dialog, the dependencies dialog, the list page and the strip of create buttons. Nothing in these files names a kind: databases, schemas, extensions and sequences are four descriptions. The extensions list shows what the server offers beside what is installed, because the list items carry `available` or `installed` in `features`. Maintenance options, export options, import options and plan options are drawn by the same `PropertyForm`.

**Every change is shown first.** A page asks the server for the statements of a change (`…/preview`, or `objects/change` without `apply`) and shows them in `ChangeDialog`; Go applies the same change. A drop names the object in bold and shows its statement as the drop options change (`DROP DATABASE … WITH (FORCE)`, `… CASCADE`). A refusal stays in the dialog with the server's message, SQLSTATE, detail and hint. A password never appears: the server's preview shows `'********'`.

| Page | What it does |
|---|---|
| Status | the head counters as tiles, the other groups as tables, one row per database, the statements that cost most where the server collects them, a refresh rate |
| Activity | sessions with state and blocking shown, "Cancel query" and "Kill" after a confirmation that names the session, locks, a refresh rate |
| Configuration | search, category, "changed" and "waiting for a restart" filters; per setting its unit, context and source; set or reset in the server's configuration or stored for a database and an account; reload |
| Replication | the state and each section the server sends, read only |
| Operations | the properties of the database or schema with Edit and Drop; what can be created in it; maintenance operations with their options, the statement, the run and what the server said; sizes and the last maintenance per table |
| Explain | the statement, ANALYZE and the engine's options; the plan as a tree with cost, estimated and actual rows, loops, time and the time spent in each step itself; a mark where the estimate was a factor of ten or more from what happened; the raw output |
| User accounts | roles with attributes and memberships, predefined roles behind a switch, create, edit (attributes, name, password, comment), drop, the password of the account in use |
| An account | attributes, member of and members with the membership options, stored settings, what it was granted in a chosen database, reassigning and dropping what it owns |
| Privileges | the grantees of the object against its privileges, with the grant option; grant, change, revoke all; at a schema or database also default privileges |
| Export | a script of the whole database or schema, or of what is ticked in a tree; or rows of a table or of a query in a bulk format; shown as text or saved under a file name template, compressed |
| Import | a script from a file or pasted, stopping at or continuing after an error, with progress, and each failed statement listed with its line, code and a link that opens it in the SQL page; at a table, delimited text with a preview and a column of the table chosen for each column of the file |

**Streams.** `lib/api.ts` has `callBody` (a raw request body, the answer read as lines of NDJSON for import progress) and `callText` (a download read as text, cut at 2 MiB, for "view as text"). A download to a file is a link to the ticket the export returned, so the browser saves it without the page holding it.

**Tests.** Unit tests beside the pure parts (`admin/plan.test.ts`, `admin/tabs.test.ts`, `objects/model.test.ts`, `accounts/model.test.ts`, `transfer/csv.test.ts`). `tests/e2e/pg/{admin,accounts,objects,transfer}.pgspec.ts` drive the pages against a real server as a superuser and as a role with no attributes: every database, role and extension a spec makes has the run's name and is dropped at the end; the one session cancelled and ended is a connection of the test process.

**What the client works around here**, to be settled in the contracts (the rows the server settled since are gone, see [The client on the server's answers](#the-client-on-the-servers-answers)):

| Gap | Workaround |
|---|---|
| There is no object kind description for a table | a table's Operations page has maintenance only |

### Phase 2 and 3 progress: PostgreSQL in the server

**Done (experimental).** A server configured with `engine: 'postgresql'` can be logged in to and used through the HTTP API.

- *Configuration.* `engine` accepts `postgresql`; `maintenance_db`, `ssl_mode`, `application_name` and `show_system_schemas` are directives; `BMA_ENGINE` and `BMA_ENGINES` in the Docker environment.
- *Registry.* `ServerEngines` resolves every configured server to its engine: `of(i)` is the MySQL core for the ported pages, `neutral(i)` the whole engine for the neutral ones, `connector(i)` either (`mysqlPages(i)` since the neutral API can answer for a MySQL server too, below). Logout, the session sweep and shutdown end the connections of every engine (`dropSession`, `dropSessionsExcept`, `closeAll`).
- *Login.* `cookie`, `config`, `http` and `signon` log in to a PostgreSQL server through the engine's `probe`. `AllowNoPassword` is checked before the connection; `AllowRoot` refuses `postgres` by name before it and any superuser after it. A refused connection shows the server's message with its SQLSTATE, or the neutral text with `hide_connection_errors`. Sign-on provisioning creates PostgreSQL logins on a server of the configuration.
- *Neutral API.* Tree, search, completion, the type catalogue, descriptions, browse with filters, sorting, paging, counts and truncation, signed record tokens, change sets with preview, the insert form, the console (split, per-statement results, error places, limit and offset, editable results, sticky tabs, cancel) and definitions through `pg-ddl`.
- *Tests.* `apps/server/test/pg/*.pg.test.ts` in the `pg` project (`BMA_PG_VERSION=<major> pnpm vitest run --project pg apps/server/test/pg`), over HTTP against PostgreSQL 15 and 19; unit tests of the contracts, the registry, the console sessions and the record tokens.

**Not done.** The web pages (a parallel track consumes these contracts); the SQL dump (`nativeDump` is null, `packages/pg-dump` is not wired); export and import; preferences, home, two-factor and stored metadata on a neutral server; the query history; the `server/no-engine-id-checks` rule (the word `engine` is MySQL's storage engine in too many places for a cheap rule; it comes with `engine/no-flavour-checks`); definitions on PostgreSQL 13 and 14 (`pg-ddl` starts at 15).
### The neutral API on a MySQL server

**Done (experimental, off by default).** `Servers[i].neutral_api` makes the engine-neutral routes answer for a MySQL or MariaDB server through `createMysqlEngine`, which is the boundary seen from the other side: the routes, the contracts and the record tokens that were written against PostgreSQL serve a second engine without a change to them.

- *Two questions, two answers.* `ServerEngines.mysqlPages(i)` says whether the phpMyAdmin-ported page services serve a server (their login and probe, the user preferences and the tracker of the configuration storage, the MySQL service of the agent API, every MySQL router): true for every MySQL-family server. `ServerEngines.neutral(i)` says whether the neutral API answers for it: the PostgreSQL engine always, the MySQL engine only with the directive. Before the directive the second was used for both.
- *One login, one pool.* The engine is built on the connector of the page services (`engines/mysql-neutral.ts`), so a login has the pools it had. A session opened by a neutral route joins the user link the request already holds, and takes the login's own collation, so the pool is not rebuilt between a request of one API and one of the other.
- *What the wiring settles.* A statement the server refuses is thrown by the connection layer as the API's `MysqlError`; it is thrown again in the engine's form, so the answer is `ENGINE_ERROR` as for every engine. The connection layer writes the request's statement list itself; the statements are passed on to the `StatementLog` of the open request.
- *What the engine gained (revision 2).* The `definitions` port (`SHOW CREATE` for a table, view, sequence, routine, trigger, event and for the database alone; a body is wrapped in `DELIMITER`), `DataPort.identify` (a result's rows are records when the key of their table is among the columns; a table without a key is not editable from a result), `Session.account` (`CURRENT_USER()` without its host; an administrator reads `mysql.user`, phpMyAdmin's test), `Catalog.resolveContainer`, the place of a syntax error (from the text and the line the server names), and `split` leaves out what is comments alone.
- *A database on a pooled connection.* A session in a namespace scope runs `USE`, and the server has no statement that takes the selection back: the connection is closed when it is released, as the page services close one after their own `USE`. Without that a later request without a database, of either API, found the last one current.
- *No session per tab.* The engine does not have `query.session`: every run of the console is its own connection state, a transaction left open is undone when the run ends, and `transaction` in the answer is null (`query.transactionStatus` is not there either).
- *What it does not have.* `ddl`, `accounts`, `activity`, `settings`, `status`, `maintenance`, `replication`, `explain` and `nativeDump` are absent, so their routes answer `UNSUPPORTED` and their capabilities are off; the page services have all of them under their own addresses.
- *Addresses both APIs have.* With the directive on, five addresses of the MySQL pages are the neutral API's: `GET /api/servers/:s` (the scope, now with the `neutral` block, which is what makes the web app show the neutral pages), `GET …/status`, `GET …/replication`, `POST …/privileges` (each `UNSUPPORTED`) and `GET …/databases/:db/views/form` (read as the view named `form`). Every other MySQL route answers as before; with the directive off all of them do, which `test/int/engine-neutral-mysql-off.test.ts` holds against answers recorded before the directive existed.
- *Tests.* `apps/server/test/int/engine-neutral-mysql*.test.ts` in the `int` project, on MySQL 8.4 and MariaDB 11 (`BMA_TEST_PORT=3307`); `packages/engine-mysql/test/db/revision2.dbtest.ts` with the engine's `test:db`.

**Found on the way, not changed here** (the neutral routes and contracts belong to another track): the scope route says `isMariaDb: false` for every engine; `openRequest` passes neither the request's locale nor a collation; a neutral route whose port is absent refuses instead of passing the request on, which is what takes the three administration addresses above from the MySQL pages; `ServerScope.neutral` and `ServerListEntry.engine` are documented as "the pages are the neutral ones", which a server with both APIs is not.

### PostgreSQL administration ports

The PostgreSQL engine has `accounts`, `activity`, `settings`, `status`, `maintenance`, `explain` and `replication` (`packages/engine-postgresql/src/server/admin/`), each typed more closely than the neutral port it implements (`PgAccountsPort`, `PgActivityPort`, …), tested on 15 to 19 as a superuser and as a role with no attributes. No page uses them yet.

- **Accounts.** Roles with attributes, memberships (ADMIN, and INHERIT and SET from 16), stored settings and comment; privileges of databases, schemas, tables, columns, sequences, routines, types and (from 15) configuration parameters, read from the catalogues' ACLs (`acl.ts` parses `aclitem`); default privileges. A change is a value (`AccountChange`): `preview` returns its statements with any password hidden, `apply` runs the same statements in one transaction. A password is sent as a SCRAM verifier computed here (an md5 hash where the server stores md5), so the clear text is neither sent nor logged; a password with characters outside printable ASCII is sent as it is, because SASLprep is not implemented here, and then appears in the statement log (interface request: a way for a port to mark a statement's text as secret for `StatementLog`).
- **Activity.** `pg_stat_activity` with blocking pids, `pg_locks`, cancel and terminate. A role always signals its own backends; the server's refusal for another role's backend is a `permission` error, a pid that is gone is `not-found`.
- **Settings.** `pg_settings` with context, unit, bounds, source and pending restart; ALTER SYSTEM followed by a reload unless the parameter needs a restart; SET for the session; values stored per database and per role. `editable` is per parameter: a superuser, or from 15 a role granted ALTER SYSTEM on it.
- **Status.** One snapshot under names that do not change between versions: the checkpoint counters are `checkpointer.*` whether they come from `pg_stat_checkpointer` (17) or `pg_stat_bgwriter`; `io.*` exists from 16. Statement statistics come from `pg_stat_statements` wherever the extension was created, and are null when it is not usable.
- **Maintenance.** VACUUM, ANALYZE, REINDEX and CLUSTER with the options of the server's version (`maintenance-sql.ts`); what cannot run inside a transaction block is refused before it is sent; sizes, row estimates, last (auto)vacuum and analyze per table, and the indexes of a table.
- **Explain.** `EXPLAIN (FORMAT JSON, …)` read into `PgPlan`, a tree of `PgPlanNode` with per-node exclusive times. With ANALYZE the statement runs inside a transaction that is rolled back, or a savepoint when the session already has one open.
- **Replication**: recovery state, `pg_stat_replication`, the WAL receiver, slots, publications and subscriptions (never the connection strings).
- **Grants on many objects** (accounts change kind `privilege-many`, `grantable`): the objects of a schema named one by one or, a kind selected whole, as `ALL TABLES / SEQUENCES / ROUTINES IN SCHEMA`; one statement per kind in one transaction; the preview's steps carry the `metadata` class. `AccountsPort.grantable` (optional) lists what such a grant can name with the privileges of each kind, so the page offers their intersection without knowing the engine's privilege names.
- **Jobs** (`jobs.ts`, port `jobs`, capability `jobs`): pg_cron's `cron.job` and `cron.job_run_details`, and changes `schedule`, `alter`, `unschedule` (calls of `cron.schedule`, `cron.schedule_in_database`, `cron.alter_job`, `cron.unschedule`) previewed with their safety classes. The capability is on only where the extension is installed in the connection's database (pg_cron keeps its jobs in the one database of `cron.database_name`). A password in a command or a run message (connection string, URI, `PASSWORD '…'`) is replaced by `********` in what the port returns and in the statement log. Routes: `GET [db]/jobs`, `GET [db]/jobs/runs?job&offset&limit`, `POST [db]/jobs/changes/preview` and `POST [db]/jobs/changes`.

Interface requests from this work, not applied to `engine-api`: `AccountsPort`, `SettingsPort`, `MaintenancePort` and `ExplainPort` carry only the lowest common shape (`ExplainPort.explain` takes `{ analyze }` and returns `plan: unknown`; `MaintenancePort` has no options; `SettingsPort.set` has no reset and no scope), so a generic page can list and run but every option goes through the engine's own types; `StatusSnapshot.values` is flat text, which is enough for both engines; `FeaturePorts.replication` is `unknown` for both.

### Compare, replication actions, the rarer kinds and the server export (web)

- **Compare** (`features/engine/compare/`, capability `structure.compare`): a tab of the database and of the schema. The other side is a database (and schema) of this server or of another configured server of the same engine. The answer of `POST /compare` is shown grouped by object (`compare/model.ts`), each group with the read-only plan view of the designer and its safety classes. The page never applies anything: the kept statements are copied, downloaded or handed to the query page (`sqlDraft`), and a group that loses data is unticked until asked for and then needs an acknowledgement before anything leaves the page.
- **Replication actions** (`admin/ReplicationPage.tsx`): publications and subscriptions belong to one database, so the page has a database picker. The kinds and actions come from `GET [db]/replication/actions`; an action is a described form, then the statements from `…/preview` in the change dialog, then `…/apply`. An engine without actions keeps the page a report.
- **The rarer kinds in the tree** (`packages/engine-postgresql/src/server/catalog-more.ts`): not one node per object but one node per kind that has any, kind `object-group`, feature `list:<kind>`, with the count as its badge; the web turns it into a link to the list page of the kind (`…/objects/<kind>`). Below a schema: collations, operators, operator classes and families, text search configurations and dictionaries, extended statistics, conversions. Below a database, after its schemas: foreign data wrappers, foreign servers, user mappings, casts, languages, access methods, transforms, publications, event triggers (only those of the database: object ids from 16384). In the grouped tree they are one further heading, *More objects*, present only where there are any. They are left out of a list asked for by kind or by name, and they count what the role can use unless `show_inaccessible` is set.
- **Server export** (`export.globals`, an optional pair of methods on the `nativeDump` port): `GET /transfer/globals/options` and `POST /transfer/globals` answer `dumpGlobals`' script whole; the server-level Export tab shows or downloads it and repeats the engine's warnings (a role that may not read `pg_authid` gets the script without password hashes).

### What a listing costs when it hides what the role cannot use

Measured as a role with grants on half of 200 schemas of 100 tables each (median of five, a shared machine; PostgreSQL 19 / 15, milliseconds). *Before* is the filter written as a plain condition over a listing whose schema column had two types across its branches.

| Request | all, before | filtered, before | all, after | filtered, after |
| --- | --- | --- | --- | --- |
| Objects of one schema | 102 / 725 | 174 / 147 | 20 / 19 | 15 / 19 |
| Headings of one schema (grouped) | 93 / 548 | 104 / 183 | 15 / 20 | 13 / 16 |
| Search in the database | 52 / 121 | 152 / 289 | 52 / 114 | 51 / 131 |
| Search in one schema | 39 / 118 | 87 / 135 | 28 / 37 | 28 / 36 |
| Completion, database | 29 / 30 | 84 / 108 | 24 / 35 | 56 / 63 |
| Completion, one schema | 38 / 14 | 28 / 32 | 12 / 18 | 34 / 37 |

Two things were wrong. The schema column was `text` in one branch of the listing and `name` in the others, which keeps the planner from moving `schema = $1` into the branches: every request for one schema read every relation, routine and type of the database. And the privilege test, as a plain condition, was moved into the catalogue scans and asked first, of everything. It is now a scalar sub-select, which stays where it is written and is asked of the rows the other conditions left over. Completion still costs about twice as much filtered: a relation without a table privilege is asked for column privileges, which is what lets a column grant show a table.

## Testing

Three layers.

**1. phpMyAdmin parity (O7)**, unchanged, is the oracle for MySQL and MariaDB: the parity, UI parity and integration suites. It gates phases 1 and 2.

**2. The conformance suite** (`@bettermyadmin/engine-api/conformance`) runs against every engine. It takes an engine, a fixture loader and connection settings; it has no engine names in it. Expectations come from the capabilities the engine declares: with `edit.rows` an edit must round-trip, without it `apply` must refuse cleanly, so an absent capability is tested too and a declared one cannot be skipped. The fixture is one neutral definition (containers, fields with a representation, records, relations) that each engine's loader turns into its own DDL. The loader is part of an engine package's test support and replaces the direct `mysql2/promise` imports of the integration helpers over time (`apps/server/test/support/app.ts`, `vendor.ts`).

**3. PostgreSQL's own oracles.** There is no reference application; PostgreSQL supplies stricter ones.

| Oracle | Verifies | Method |
|---|---|---|
| **O1** `pg_dump` double restore | Catalogue reading and definitions | BetterMyAdmin writes the DDL of database A; it is run into empty B; `pg_dump --schema-only --no-owner --no-privileges` of A and B, by the server's own pg_dump, must be equal after removing `\restrict` keys and version comments |
| **O2** Round trips | Forms, export, import, editing | create → describe → equal model; export → import → export identical; `psql -v ON_ERROR_STOP=1` loads our export; we load pg_dump's plain output of every supported major; rewriting a row with its own text leaves `row::text` unchanged |
| **O3** Output function | Value rendering | Grid text equals what the type's output function prints (what `psql -XAtq` shows) under the same session settings. This is not `SELECT col::text`: the cast differs for `boolean` (`t` against `true`), `character(n)` (the cast strips the padding) and `inet` (the cast adds `/32` or `/128`) |
| **O4** PostgreSQL's parser | The statement splitter | Differential test against `libpg-query` over PostgreSQL's `src/test/regress/sql` corpus; for files with psql commands and COPY blocks, psql with `log_statement = all` |
| **O5** The `regression` database | Coverage of object kinds | The database PostgreSQL's test run leaves behind is fixture A of O1 and O2; the skip-list is explicit and its length is the coverage number |
| **O6** pgAdmin's RESQL scenarios | DDL generation | 110 scenario files, 1,645 create/alter/delete steps with expected SQL per version; replayed in order, compared after normalising pgAdmin's formatting; create steps first |
| **O7** phpMyAdmin | MySQL and MariaDB | The existing suites |

**Type-fidelity matrix.** Types are enumerated from the live `pg_type`, so a type added by a new major shows up as an untested row and fails "every type has samples". For each type, sample literal and container form (scalar, array, domain, composite field): insert through the edit path with the sample sent as a typed parameter (`$1::T`, which runs the type's input function; a cast from `text` does not, and `text::regclass` for instance rejects OIDs and `-`), then read equals the output function's text (O3); the stored value `IS NOT DISTINCT FROM` the same typed parameter; writing the printed text back leaves the value unchanged, checked under the default session settings only, because printed text is not always valid input otherwise (with `extra_float_digits = 0` the largest `float8` does not read back); COPY and INSERT exports re-import to the same multiset; the displayed type equals `format_type`. The same method applies to MySQL, with `CAST(col AS CHAR)` as the reference.

**Environment.** `docker/dev.compose.yml` gains `postgres15` … `postgres19` services (official images) and CI's integration matrix gains them; the conformance suite and O3/O4 run on every major per change, O1/O2 on the `regression` database on 15 and 19 per change and on all majors nightly. Three more configurations, nightly: a non-superuser role, PgBouncer in transaction mode, a PostGIS image. Sample data is Pagila 3.1.0, which is MIT-licensed (`tests/pg/fixtures/pagila/PROVENANCE.md`); the current Pagila is under the PostgreSQL Licence but needs PostgreSQL 18 functions and pgvector, so it does not load on 15 to 17. Emulators (`pg-mem`, PGlite) are not oracles and are not used.

**SQLite** needs no server: `pnpm test:sqlite` runs the conformance suite and the engine's own tests on files in temporary directories ([notes](#sqlite-engine-notes)), per push.

Test targets are selected as today, by environment (`BMA_TEST_ENGINE`, `BMA_TEST_PORT`); `test:pg` runs the integration project against PostgreSQL the way `test:mariadb` does against MariaDB.

## Choices that differ from the obvious alternative

- **Engine packages under `packages/`, not a top-level `engines/` directory.** The workspace, the convention checker and the test projects already cover `packages/*`, and the MySQL-specific packages are already there.
- **`sql-gen`, `sql-lexer` and `mysql-types` are not renamed or merged into the engine package.** They are large, have their own fixtures generated from phpMyAdmin, and are consumed by the lint worker in the browser. An import rule gives the same isolation as a move.
- **`MYSQL_ERROR` stays the MySQL engine's envelope code** instead of becoming an alias of a neutral code: its fields are part of what the parity suites compare, and the client's handling keys on `kind` either way.
- **The MySQL navigation tree and browse grid keep their phpMyAdmin-ported producers** and are mapped onto the neutral shapes at the edge, instead of being rebuilt on `Catalog.children` and `DataPort.browse`. Their output is compared with phpMyAdmin's node by node and cell by cell; a rebuild would risk parity for no user-visible gain. PostgreSQL uses the neutral path from the start.
- **MySQL-only pages are not generalised.** Privileges, replication, engines, events and the rest keep their contracts and services and are reached through capabilities. A second engine's equivalent (PostgreSQL roles) is a new page, sharing components where they fit.
- **Sessions are objects with `execute`/`release`**, passed to stateless ports, instead of a fully stateless engine that takes a connection handle id: pooled connections already live in the server process, and the out-of-process bridge can represent a session as an id on its side of the socket.

## Open decisions

Each has a default that is followed unless decided otherwise.

| # | Decision | Default |
|---|---|---|
| 1 | Confirm PostgreSQL Licence / GPL-2.0-only compatibility against the FSF licence list before borrowing pgAdmin files | Confirm first; until then write our own queries, reading pgAdmin's for reference only |
| 2 | Supported PostgreSQL range | 15 to 19; 13 and 14 best-effort |
| 3 | pgAdmin's DDL templates: a Jinja-compatible renderer, or translation to TypeScript | Translate: the templates depend on Python pre-processing, and TypeScript is type-checked |
| 4 | Statement splitter: hand-written with `libpg-query` as test oracle, or `libpg-query` at runtime | Hand-written; the parser's WebAssembly build is a test dependency only |
| 5 | Visual EXPLAIN: embed pev2 (a Vue component, PostgreSQL Licence) or write a React view | Write a React view on the JSON plan, in phase 5 |
| 6 | Editing rows of a table without a key | Allowed, addressed by `ctid` plus the row's values, one statement, refused unless exactly one row matches |
| 7 | Stored metadata for PostgreSQL servers | The local store; a schema on the server later, behind the same driver |
| 8 | Which pmadb-only features PostgreSQL gets | Internal relations, display columns, column comments, export templates, designer pages; not tracking, not central columns |
| 9 | The product name once it covers PostgreSQL | Unchanged |
| 10 | PostgreSQL forks and managed-service specifics | Not targeted; a fork becomes a flavour with its own capability computation when requested |
| 11 | How the MongoDB engine is delivered | Out-of-process bridge, after phase 5; needs a legal review of the bridge approach before release |
| 12 | `Servers[i]` keys for PostgreSQL (`maintenance_db`, `ssl_mode`, `application_name`, `show_system_schemas`) | As listed under [configuration](#configuration) |
| 13 | Machine clients (agent API, scripts) when sign-on moves from Cloudflare Access to NetBird | People: decided, OpenID Connect, with NetBird as the network gate. Services: a bearer token of the same issuer (client credentials) through the `oidc` source, or one NetBird peer per machine; decided with the deployment |
| 14 | Timed access: where requests, approvals and grants live (an external system behind the `AccessGate`, or built in), and who locks logins at expiry | Parked. The gate interface, the cookie cap and `lockLogin` / `unlockLogin` exist; no workflow, pages or storage are designed |
| 15 | Export auditing and approval: a record of every export (who, when, which server and objects, the format and options, the exact query or statements that produced it, row and byte counts, where it went), telemetry on export activity, and an approval step before an export may run (for example above a size, for marked schemas, or for everyone but a standing group) | Parked with 14, for the same discussion: an export gate would use the same request, approval and grant machinery as the `AccessGate`, and the audit record belongs with the sign-on audit trail. It must hold for every engine and every way out (export page, query results download, agent API), so the hook sits in the neutral export path, not in an engine. Nothing is designed or built |
| 16 | Microsoft SQL Server as a further engine | After PostgreSQL and before a document engine: a third SQL engine tests the ports (`tedious`, MIT). Not started |

## Sources of the design

The engine boundary follows what mature multi-engine systems converge on: one factory object per engine chosen at connection time (Kysely's `Dialect`, SQLAlchemy's `Dialect`), optional operations that are absent instead of throwing (Trino's `ConnectorMetadata`), a closed capability vocabulary evaluated against the live server (Metabase's `database-supports?`, Adminer's `support()`), per-type operators in the schema instead of global flags (Hasura's NDC), a browser-safe and a server half per engine and a neutral filter tree and change set for documents (DbGate), node features sent to the web client so it needs no engine names (CloudBeaver), and conformance suites whose exemptions come from declared capabilities (SQLAlchemy's dialect suite, Trino's `BaseConnectorTest`). The cautionary cases are equally specific: one abstract class with dozens of mandatory methods and a document client that throws from eight of them, and a SQL `WHERE` string used as the universal edit protocol, which corrupted documents in a MongoDB plugin.

## Designer pages (web)

Creating and altering objects is one form, drawn from the object kinds an engine describes
(`ObjectKindSpec`), in `apps/web/src/features/engine/objects/` and `designer/`:

- A property of type `list` with `item` fields is a grid of records (`designer/RecordList.tsx`): the
  columns of a table, the checks of a domain. The first short fields of a record are the cells of its
  row; the rest open below it. A record keeps the name it was read with, so a new name is a rename.
- A property of type `type` suggests the types of the type catalogue (`designer/context.tsx`).
- A preview's statements carry what they cost as data (`NativeQuery.step`: classes, note,
  warnings, the statement without its comment) and are shown statement by statement with the classes
  as marks (`designer/plan.ts`, `PlanView.tsx`); a plan with a `destructive` statement waits for a
  tick before Go.
- A drop lists what depends on the object and offers the kind's drop options (CASCADE).
- The Structure page of a record container has Change and Drop for the container, Change and Drop on
  each column, Add column, and a list with create, edit and drop for every kind the engine keeps
  below it (`designer/TableObjects.tsx`, titled with the kind's `labelPlural`); kinds the container
  has nothing of share one "Add:" row. The page of any other object has Change and Drop where its
  kind has a form (`designer/SelfActions.tsx`).
- A kind whose form has a grid of records opens as a page, not a dialog (`designer/TableDesigner.tsx`,
  `ObjectEditorPage`): the Structure page's address with `?design=1`, `&column=<name>` to open on a
  record, `&add=1` on a new one (`designer/design-address.ts`). Leaving with something typed asks.
- `PropertySpec.hidden` is carried and never shown; `PropertySpec.fixed` is set at creation and shown
  locked afterwards, with the reason (a partition key). `ObjectKindSpec.covers` names the tree kinds
  a form serves besides its own (`function` covers `procedure`, `type` covers `domain`).
- Definitions as forms (`designer/builders/`). An engine keeps some definitions as one text (a
  constraint, the key of an index, a routine). Where a kind says a field has parts
  (`PropertySpec.parts`: a `shape`, the `choices` of its fields in the engine's own words, and what
  a new definition of each variant starts with), the page shows the parts as fields. The engine does
  the reading and the writing: `POST [ns]/objects/parts {kind, property, text}` answers the parts of
  a definition, or `null` when it could not write the same text back from them (the field then
  stays text, with the reason shown); the same route with `{kind, property, parts, named?}` answers
  the text the parts make ("Edit as SQL"); and a change may carry the parts as the value of the
  field (a map cell), which the change planner puts together before it plans (`DdlPort.takeApart`,
  `DdlPort.putTogether`). The page holds no definition text and asks no query language: which form
  a field gets is decided by `parts.shape` alone (`constraint`, `index-key`, `routine`), and a shape
  the page has no form for stays text. A row of an index key that is the name of a column is sent
  as the column, so the engine writes the name its way.
  In the PostgreSQL engine the parts are in `packages/engine-postgresql/src/server/objects/parts/`
  (`constraint.ts`, `indexColumns.ts`, `routine.ts`; `lossless` in `sqltext.ts` is the test that a
  definition round-trips). Keys can be deferrable; the clauses of newer servers (`WITHOUT OVERLAPS`,
  `PERIOD`, `NOT ENFORCED`) are parts only of a definition that has them. What stays text:
  `EXCLUDE`, a routine with `TRANSFORM FOR TYPE`. The round trip is tested over fixed definitions
  (`test/parts.test.ts`) and over every constraint, index key and routine of the server's own
  `regression` database where a server has one (`test/pg/parts.pgtest.ts`; 19: constraints 266 of
  266, index keys 302 of 302, routines 289 of 290; 15: 205 of 205, 248 of 248, 264 of 265).
- A new routine. Its form has a name and a definition; the engine writes the name of the form into
  the definition, gives the reference the arguments the definition says, finds a routine under
  either way its arguments are printed (with the default `IN` or without), and under its name alone
  while no other routine of the schema shares it. The pages work none of that out.

Removed by contract changes: the hidden record field (`PropertySpec.hidden`), the table of tree kinds
per form (`ObjectKindSpec.covers`), and the classes read out of statement comments
(`NativeQuery.step`).
| The record field `was` is carried and never shown (`HIDDEN_ITEM_FIELDS` in `designer/plan.ts`) | A hidden flag on `PropertySpec` |
| Safety classes, notes and warnings are read out of the comment above each statement | A structured preview on the `ddl` port |
### The Designer on an engine-neutral server

The Designer (the diagram of tables and relations: `apps/web/src/features/database/designer/`) is one
component for every engine. What differs between engines is behind `DesignerBackend`
(`designer/backend.ts`): the calls that load tables, relations and pages, the statements a relation
becomes, where the links of the canvas lead, which MySQL-only parts are shown (display column, the
relational schema export plugins, the Help link), the owner printed before a table's name, and the
buttons a backend adds. The default backend is phpMyAdmin's Designer for MySQL, call for call; a
MySQL server's page never sets another.

A server with the engine-neutral pages has the tab `Designer` on a database and on a schema where
the connection has `objects.foreignKey`. Its backend is `apps/web/src/features/engine/erd/`:

- **Data.** `GET /api/servers/:s/databases/:db/designer[?schema=]` answers the Designer's contract
  (`packages/contracts/src/engine-designer.ts`) from `Catalog.children` and `Catalog.describe`: a
  table's owner is its schema, a column's key mark comes from keys and unique indexes, a reference
  of several columns is one relation per pair of columns with the constraint's name. References
  to another schema are drawn when both tables are on the canvas (the database's Designer; tables
  of another schema can be added to a schema's). The schema is printed before a table's name when
  the canvas has tables of more than one. At most 300 tables per schema are read (`truncated`).
- **Relations.** Connecting two columns, or deleting a line, is a `RelationChange` the engine turns
  into an ordinary change of its `constraint` kind (`DdlPort.relationChange`, optional; PostgreSQL:
  `objects/relations.ts`). `POST …/designer/relation` previews it (`script`) or runs it (`apply`),
  so the page shows the statements with their safety classes (`PlanView`) before anything runs and
  no statement is written outside the engine. The canvas connects one column to one; a reference
  of several columns is made in the table's form.
- **Buttons the backend adds.** Arrange tables (columns by reference depth, `erd/layout.ts`), zoom,
  the diagram as SVG or PNG (`erd/svg.ts`, drawn from the canvas as it stands, in the page's
  colours), and the schema's Definition page for its SQL. Create table and a table's title lead to
  the schema's object list and the table's Structure page.
- **Not there.** The visual query builder, the display column and the relational schema export
  plugins: they are phpMyAdmin features over MySQL and its configuration storage.

#### Saved pages

A Designer page (a name and where each table stands, shown or hidden) is not the database's: it is
kept by BetterMyAdmin. For engine-neutral servers there is one store for such named layouts, the
table `saved_pages` of the local store (`DataDir/local-metadata.sqlite`, `LocalMetadataStore`):

| Column | |
| --- | --- |
| `server`, `username` | the server entry and the login (under the neutral pages' own prefix, as recent and favourite tables) |
| `kind` | whose pages they are: `designer` |
| `scope` | what they are of: the database |
| `name` | unique within the four above |
| `data` | the page, JSON the owning feature reads and writes |

The store is engine-independent and server-side, so a page follows the account, not the browser.
Without a `DataDir` the pages are kept in the session and end with it; the answer says which
(`pageStore`: `local` or `session`). The Designer's own browser storage (IndexedDB, used on MySQL
when the configuration storage is missing) is not used on these servers. The pages of a database
are shared by its Designer and the Designers of its schemas. The side menu's switches are kept in
the session.

Follow-ups: the pages behind `MetadataDriver` with the other per-user features when the neutral
pages get their metadata interface (then a store on the PostgreSQL server becomes possible, open
decision 7); export templates and saved compare settings as further `kind`s.

### Recent and favourite tables

A server with the engine-neutral pages has the same two lists above the tree as phpMyAdmin's (`Recent`, `Favorites`), kept differently: in the browser's storage, one shelf per server, by the page address of the table (database, schema where the engine has schemas, table) — `apps/web/src/features/navigation/engine/recents.ts`, shown by `EngineQuickWarp.tsx`. A table's page puts it at the front of Recent once its description loaded; a table the server no longer has leaves both lists when its page is asked for. The star in the list of a schema's objects adds a record container to Favorites. Each shelf holds ten tables. Nothing is sent to the server: the lists are of one browser, not of one account, until the neutral pages have a metadata store.

### Follow-ups on the pages

- **Session loss.** `sessionLost` and `transactionLost` of an execute answer, or of its error, make the query page say that its connection is gone and whether an open transaction was rolled back; the transaction mark goes back to "No transaction" and the next run starts a new session (`sessionLost.ts`).
- **Execute form.** An argument is given as a value, the empty string, NULL, or left to its default; the last is offered only where the catalog says the argument has one (`pronargdefaults`) and is what such an argument starts as. Nothing typed is not a value: the form says so and offers no statement until every argument is settled. Unnamed arguments can only be left out at the end (`callProblems` in `objectFacts.ts`; the statement itself is written by the server, `objects/statement`).
- **Printed values.** On the administration and object pages a list without members prints as nothing, a switch as Yes or No, a property that is a count of bytes as a size with the exact number in its title. The Activity table keeps a statement on one line unless full queries are asked for.
- **A missing table** is reported with the server's message for a table, not for the last kind of container that was tried.

### The shell on an engine-neutral server

Settings, the console drawer, the keyboard shortcuts and the command palette are the shell's, not MySQL's. A server of another engine has them, each with the parts left out that only a MySQL server can answer.

- **Settings.** `/s/N/preferences/…` shows the pages of phpMyAdmin's Settings (`features/engine/shell/EnginePreferences.tsx` over the same components). A server of another engine has no configuration storage in its database, so `MetaRequest.storage` gives it empty relation parameters and the preferences go where they go on a MySQL server without `pmadb`: the local store when `DataDir` is set (per login, kept across sessions), the session otherwise, with the notice saying which. The preferences, console and theme routes are mounted before the gate that keeps the MySQL pages from other engines, and the stored preferences are applied to every request. Left out: the Export and Import pages (they set the defaults of the MySQL dump and import pages), and two-factor authentication where the storage does not last. The form pages say that some settings only take effect on MySQL and MariaDB servers. An address of a page that is left out answers "not available", not a broken tab. Two-factor authentication set up here is asked for at the next login of any engine.
- **Console.** The drawer (`EngineConsole.tsx`, the same `#pma_console` markup and options card) has no executor of its own: a script typed there is handed to the query page of the place the user is at — the schema of the table that is open, the database, or the server — which runs it on its own session and reports back what ran (`sql-draft.ts`: `SQL_DRAFT_EVENT`, `SQL_RAN_EVENT`). So a transaction opened in the drawer is the query page's, and results are shown once, in the page. The drawer keeps the history of the browser tab (arrow keys, the History card, Clear) and the options of the MySQL console except "current query"; bookmarks and the SQL debug card belong to the configuration storage and the MySQL session and are not shown.
- **Keyboard shortcuts.** `ShortcutLayer` is mounted for every server. A shortcut that leads to a MySQL page is marked so in `shortcuts.ts` and neither bound nor listed on another server; the tabs of the level (`D S`, `T B`, …) follow the tabs the engine's pages show.
- **Command palette.** `EnginePalette.tsx` shares the frame and the list of the MySQL palette (`PaletteFrame`, `PaletteList`, `useCommonCommands`). It offers the tabs of the level (registered by `LevelTabBar`), the recent tables, the common commands, and the objects the neutral search finds by name, of every kind the engine's search takes (`searchKinds`), within the database the user is in where there is one.

### References in the data pages

A value of a field that takes part in a reference (`ContainerDescription.relations`) is a link to the record it names, and the forms that take such a value offer the records to choose from. Everything is read from the engine interface; no page knows an engine (`features/engine/foreign.ts`).

- **Links.** In the rows of a table, and in the result of a query where a column says where it comes from (`ColumnMeta.source`; the references of the source containers are read in one request per result, `POST /api/servers/N/references`, which answers null for a source that cannot be described — a table-valued function, an object only the session of the query sees — so such a result has no links and no failed request; `useReferences.ts`), a value links to the target's browse page filtered by equality on the target's fields. A reference of several fields needs every one of its values in the row: a NULL part names no record and is no link. The target is addressed in full, so a reference into another schema leads there. A column that is in several references links by the first.
- **Picker.** The insert form, the edit form and a table's search form have a button beside such a field that opens the rows the reference can name (`ForeignPicker.tsx`): the target's key fields first, then the fields that tell records apart, paged, and searched as a person types by a `FilterText` over those fields (revision 5). Picking a record fills every field of the reference in the form, not only the one the button is at; the record the form names now is marked. An engine that does not declare `filter.text` gets the list without the search box. The in-grid cell editor has no picker: Edit opens the form.

### The browse grid

- **Columns.** Hidden and reordered columns of a table are kept in the browser's storage per server and table (`columnView.ts`), set in the Columns dialog or by dragging a heading. The arrangement is of the view only: the request, the edits and the export of ticked rows name fields, never positions.
- **Page size.** The choice starts from the user's `MaxRows`. Any number can be typed; `limit=all` is "Show all", which asks first for a large table and is one page of at most 10 000 records, the most a browse request takes.
- **Rows.** Each row of a container that can be written has Edit (`…/edit?id=<record>`), Copy (`…/insert?copy=<record>`) and Delete. The record form (`InsertPage.tsx`, `recordForm.ts`) reads the whole record, so a value the grid cut short is whole in it; an edit writes only the fields that changed, on the version that was read where the engine keeps one, and can be stored as a new row instead; a copy leaves a field the engine numbers to the engine. The form takes several rows at once ("Add another row").
- **With selected.** Delete, Copy (one form per ticked row; the records are named in the address, or handed over in memory when the address would be too long) and Export as CSV, JSON or to the clipboard. The export is made in the browser from whole records; the table's Export tab remains the way to a dump.
- **Addresses.** `pos`, `limit`, `sort` and `filter` are in the address as before. A record is named by its signed token, valid for the login session it was issued in; an address of a record that is gone says so.
