import {
  type BrowsePage,
  type ChangeSet,
  type ColumnMeta,
  type CompletionSchema,
  type ContainerDescription,
  type Count,
  type Cell as EngineCell,
  type EngineError,
  type Filter,
  type InsertForm,
  type NodeFacts,
  type RecordData,
  type RelationDescription,
  type TreeNode,
  type TypeGroup,
  type TypeInfo,
  changeSetIssues,
  filterIssues,
  isCell,
} from '@bettermyadmin/engine-api'
import { z } from 'zod'

/**
 * The engine-neutral API (docs/architecture/18-multi-engine.md#contracts-paths-and-pages): what the
 * pages of a server that is not served by the phpMyAdmin-ported MySQL services call. Requests are
 * validated here; the data model of the answers is the one of packages/engine-api (TreeNode,
 * ContainerDescription, BrowsePage, …), which the web app imports from there.
 *
 * No query-language predicate crosses this API: a record is addressed by the identity token the
 * server issued (`RecordToken`), an edit is a change set, a filter is a tree.
 *
 * Paths (all below /api/servers/:s; a database and schema are path segments, a record container is
 * `<kind>s/<name>`, e.g. `tables/orders`, `views/v`, `matviews/m`, `foreign-tables/f`):
 *
 *   GET  tree                                             EngineTreeQuery      → EngineTreeResponse
 *   GET  search                                           EngineSearchQuery    → EngineTreeResponse
 *   GET  scope                                            ?ref=                → EngineScope
 *   GET  databases/:db[/schemas/:schema]/scope                                 → EngineScope
 *   GET  …/<kind>s/:name/scope                                                 → EngineScope
 *   GET  databases/:db[/schemas/:schema]/completion                            → CompletionSchema
 *   GET  databases/:db[/schemas/:schema]/types                                 → EngineTypesResponse
 *   GET  databases/:db[/schemas/:schema]/types/describe   ?type=               → TypeInfo
 *   GET  databases/:db[/schemas/:schema]/definition       EngineDefinitionQuery → EngineDefinitionResponse
 *   POST [databases/:db[/schemas/:schema]/]execute        EngineExecuteRequest → EngineExecuteResponse
 *   POST execute/cancel                                   EngineCancelRequest  → EngineCancelResponse
 *   POST execute/close                                    EngineCloseRequest   → { ok: true }
 *   POST execute/keep-alive                               EngineCloseRequest   → EngineKeepAliveResponse
 *   GET  databases/:db/schemas/:schema/<kind>s/:name                           → ContainerDescription
 *   POST …/<kind>s/:name/browse                           EngineBrowseRequest  → EngineBrowseResponse
 *   POST …/<kind>s/:name/count                            EngineCountRequest   → Count
 *   POST …/<kind>s/:name/record                           EngineRecordRequest  → EngineRecordResponse
 *   GET  …/<kind>s/:name/insert-form                                           → InsertForm
 *   POST …/<kind>s/:name/changes/preview                  EngineChangesRequest → EngineChangesPreview
 *   POST …/<kind>s/:name/changes                          EngineChangesRequest → EngineChangesResponse
 *   POST …/<kind>s/:name/replace/preview                  EngineReplaceRequest → EngineReplacePreview
 *   POST …/<kind>s/:name/replace                          EngineReplaceRequest → EngineReplaceResponse
 *   GET  …/<kind>s/:name/definition                       EngineDefinitionQuery → EngineDefinitionResponse
 */

// ── addressing ─────────────────────────────────────────────────────────────────────────────────

export const RefSegment = z.object({ kind: z.string().min(1), name: z.string().min(1) })
export type RefSegment = z.infer<typeof RefSegment>

/** The path of an ObjectRef: from the outermost namespace inwards. The server is the request's. */
export const RefPath = z.array(RefSegment).max(8)
export type RefPath = z.infer<typeof RefPath>

/** A JSON value in a query-string parameter. */
const jsonParam = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => {
    if (typeof v !== 'string') return v
    try {
      return JSON.parse(v)
    } catch {
      // not JSON: left as the text it is, which no schema of a reference accepts
      return v
    }
  }, schema)
const queryFlag = z.preprocess(
  (v) => (v === undefined || v === '' ? undefined : v === '1' || v === 'true'),
  z.boolean().optional(),
)
const intParam = (min: number, max: number, fallback: number) =>
  z.preprocess(
    (v) => (v === undefined || v === '' ? fallback : Number(v)),
    z.number().int().min(min).max(max),
  )
const listParam = z.preprocess(
  (v) => (typeof v === 'string' && v !== '' ? v.split(',') : undefined),
  z.array(z.string().min(1)).max(32).optional(),
)

/**
 * A record identity as the client holds it: the engine's identity and the server's signature over
 * it, valid for the login and the container it was issued for. Opaque; sent back unchanged.
 */
export const RecordToken = z.string().min(1).max(16_384)
export type RecordToken = z.infer<typeof RecordToken>

// ── tree, search ───────────────────────────────────────────────────────────────────────────────

/** GET tree: the children of a node; without `parent`, of the server. */
export const EngineTreeQuery = z.object({
  parent: jsonParam(RefPath.optional()),
  kinds: listParam,
  search: z.string().max(256).optional(),
  pos: intParam(0, 1_000_000_000, 0),
  limit: intParam(1, 1000, 250),
  /**
   * `grouped=1`: where the children are of several kinds (the objects of a schema), one heading per
   * kind with its count (`TreeNode.group`) instead of the children; the children of a heading are
   * asked with `kinds`. An engine without headings answers the children.
   */
  grouped: queryFlag,
  /** `facts=1`: also `TreeNode.facts` (owner, comment, row estimate, size; encoding of a database). */
  facts: queryFlag,
})
export type EngineTreeQuery = z.infer<typeof EngineTreeQuery>

/**
 * GET search: names matching `text` below `scope`: every kind the tree lists. `kinds` narrows it.
 * The parts of containers (columns, indexes, triggers) are searched when their kind is in `kinds`
 * or with `parts=1`; `comments=1` also matches comments (`TreeNode.match` is then 'comment' for a
 * node whose name did not match). `pos` skips matches; `more` of the answer says whether a next
 * page exists.
 */
export const EngineSearchQuery = z.object({
  scope: jsonParam(RefPath.optional()),
  text: z.string().max(256),
  kinds: listParam,
  limit: intParam(1, 500, 50),
  pos: intParam(0, 100_000, 0),
  parts: queryFlag,
  comments: queryFlag,
})
export type EngineSearchQuery = z.infer<typeof EngineSearchQuery>

export interface EngineTreeResponse {
  nodes: TreeNode[]
  /** `search` only: matches exist beyond this page. */
  more?: boolean
}

/**
 * GET …/scope: a database, a schema, a record container or another object as a page scope. `tabs`
 * are the keys of the tab bar in display order (the client's registry says what each key is),
 * `features` what the login may do with the object, `facts` what a heading shows.
 */
export interface EngineScope {
  ref: { server: number; path: RefPath }
  /** 'namespace': a database or a schema. 'container': a record container. 'object': anything else. */
  level: 'namespace' | 'container' | 'object'
  /** The engine's kind: 'database', 'schema', 'table', 'view', 'sequence', 'function', … */
  kind: string
  label: string
  tabs: { key: string }[]
  features: string[]
  facts: NodeFacts
  /**
   * The capability keys of the connection that serves this scope. They are the server's
   * (`ServerScope.caps`) except where a database is opened with fewer rights than the server
   * offers: a SQLite file the person may open and not change has none of the keys that write.
   * Pages below a database decide on these.
   */
  caps: string[]
}

export interface EngineTypesResponse {
  groups: TypeGroup[]
}

// ── records ────────────────────────────────────────────────────────────────────────────────────

const issuesOf = (ctx: z.RefinementCtx, issues: { path: string; message: string }[]) => {
  for (const i of issues) ctx.addIssue({ code: 'custom', message: `${i.path}: ${i.message}` })
}

/** A filter tree. A `raw` node needs the capability `filter.raw`, which the server checks. */
export const EngineFilter = z
  .custom<Filter>((v) => v !== null && typeof v === 'object')
  .superRefine((v, ctx) => issuesOf(ctx, filterIssues(v, { allowRaw: true })))

const FieldPath = z.array(z.string().min(1)).min(1).max(16)

/** POST …/browse */
export const EngineBrowseRequest = z.object({
  filter: EngineFilter.nullable().default(null),
  sort: z
    .array(z.object({ field: FieldPath, dir: z.enum(['asc', 'desc']) }))
    .max(64)
    .default([]),
  page: z
    .union([
      z.object({ offset: z.number().int().min(0), limit: z.number().int().min(1).max(10_000) }),
      z.object({ after: z.string().nullable(), limit: z.number().int().min(1).max(10_000) }),
    ])
    .default({ offset: 0, limit: 25 }),
  projection: z.array(FieldPath).max(2000).optional(),
  /** Cut long text and binary values at this many characters; the whole value comes from `record`. */
  truncate: z.number().int().min(1).max(1_000_000).optional(),
  /** Also count the records the filter accepts: 'auto' is the engine's choice of how. */
  count: z.enum(['none', 'auto', 'exact', 'estimate']).default('auto'),
})
export type EngineBrowseRequest = z.input<typeof EngineBrowseRequest>

/** A record of a page: `id` is a RecordToken, null when the record cannot be addressed. */
export type EngineRecord = Omit<RecordData, 'id'> & { id: RecordToken | null }
/** GET :ns/containers/:name: the container of a name, whatever its kind. */
export interface EngineContainerResolved {
  ref: { server: number; path: RefPath }
  kind: string
}

/**
 * POST /api/servers/:s/references: the references of several record containers at once, for the
 * links of a query result. A container that is not there, or that only the session of the query
 * sees, answers null: the result then has no links for it, and nothing failed.
 */
export const EngineReferencesRequest = z.object({ containers: z.array(RefPath.min(1)).max(16) })
export type EngineReferencesRequest = z.input<typeof EngineReferencesRequest>
export interface EngineReferencesResponse {
  relations: (RelationDescription[] | null)[]
}

export interface EngineBrowseResponse extends Omit<BrowsePage, 'records' | 'count'> {
  records: EngineRecord[]
  count: Count | null
}

/** POST …/count */
export const EngineCountRequest = z.object({
  filter: EngineFilter.nullable().default(null),
  mode: z.enum(['auto', 'exact', 'estimate']).default('auto'),
})
export type EngineCountRequest = z.input<typeof EngineCountRequest>

/** POST …/record: one record, whole. */
export const EngineRecordRequest = z.object({ id: RecordToken })
export type EngineRecordRequest = z.infer<typeof EngineRecordRequest>
export interface EngineRecordResponse {
  /** null: the record is gone, or has changed since the identity was issued. */
  record: EngineRecord | null
}

/**
 * POST …/changes and …/changes/preview: the changes of a change set, for the container of the path.
 * Each `id` is a RecordToken of that container.
 */
export const EngineChangesRequest = z.object({
  changes: z
    .custom<ChangeSet['changes']>((v) => Array.isArray(v))
    .superRefine((v, ctx) =>
      // the container is the path's: only the changes are the client's
      issuesOf(
        ctx,
        changeSetIssues({ container: { server: 1, path: [{ kind: 'x', name: 'x' }] }, changes: v }),
      ),
    ),
  /** Answer each inserted or updated record as stored (capability `edit.returning`). */
  returning: z.boolean().default(false),
})
export type EngineChangesRequest = z.input<typeof EngineChangesRequest>

export const EngineNativeQuery = z.object({
  language: z.string().min(1).max(64),
  text: z.string().max(64 * 1024 * 1024),
  /** Text, null or a binary cell for each parameter (`NativeQuery.params`). */
  params: z
    .array(z.custom<EngineCell>((v) => isCell(v)))
    .max(65_535)
    .optional(),
  /** A planned statement: its safety classes, note, the plan's warnings and the statement alone. */
  step: z
    .object({
      classes: z.array(z.string().max(64)).max(16),
      note: z.string().max(4096),
      warnings: z.array(z.string().max(4096)).max(64),
      statement: z.string().max(64 * 1024 * 1024),
    })
    .optional(),
})
export type EngineNativeQuery = z.infer<typeof EngineNativeQuery>

export interface EngineChangesPreview {
  statements: EngineNativeQuery[]
}
export interface EngineChangesResponse {
  /** 'all': one transaction, nothing is kept when a change fails. 'each': one by one. */
  atomicity: 'all' | 'each'
  /** True when every change was applied. */
  ok: boolean
  results: {
    affected: number
    id: RecordToken | null
    record?: EngineRecord
    error?: EngineError
    /** The change matched no record: the record was changed or removed since it was read (`ApplyResult`). */
    stale?: true
  }[]
  executed: EngineNativeQuery[]
}

/** POST …/replace and …/replace/preview: find and replace in one text field (capability `edit.findReplace`). */
export const EngineReplaceRequest = z.object({
  field: z.array(z.string().min(1)).min(1),
  find: z.string().min(1),
  replaceWith: z.string().default(''),
  regex: z.boolean().default(false),
})
export type EngineReplaceRequest = z.input<typeof EngineReplaceRequest>
export interface EngineReplacePreview {
  rows: { original: string; replaced: string; count: number }[]
}
export interface EngineReplaceResponse {
  affected: number
  executed: EngineNativeQuery[]
}

// ── definitions ────────────────────────────────────────────────────────────────────────────────

const flag = z.preprocess(
  (v) => (v === undefined ? undefined : v === '1' || v === 'true'),
  z.boolean().optional(),
)

/** GET …/definition: the statements that recreate the object (or the schema, or the database). */
export const EngineDefinitionQuery = z.object({
  owner: flag,
  privileges: flag,
  comments: flag,
  ifNotExists: flag,
  drop: flag,
})
export type EngineDefinitionQuery = z.infer<typeof EngineDefinitionQuery>
export interface EngineDefinitionResponse {
  query: EngineNativeQuery
  /** What could not be written as it is in the source. */
  warnings: string[]
}

// ── the query console ──────────────────────────────────────────────────────────────────────────

/** POST …/execute */
export const EngineExecuteRequest = z.object({
  query: EngineNativeQuery.omit({ params: true }),
  /** Rows shown per result; a statement that can be limited is. */
  limit: z.number().int().min(1).max(100_000).default(1000),
  offset: z.number().int().min(0).default(0),
  /** Replaces the order of a result (one statement only); a column is a column of the result. */
  orderBy: z
    .array(z.object({ column: z.string().min(1), dir: z.enum(['asc', 'desc']) }))
    .max(64)
    .optional(),
  /** After a failing statement: stop (the default) or run the rest. */
  onError: z.enum(['stop', 'continue']).default('stop'),
  /**
   * The console tab: with the capability `query.session` its statements run on one session that is
   * kept between requests (temporary tables, SET and open transactions stay), until `execute/close`,
   * the logout, or ten idle minutes. Without it each request runs on a pooled session.
   */
  tab: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
  /**
   * The most a cell of a result holds: characters of text, bytes of binary data. A longer value is
   * cut and named in `EngineStatementResult.truncated`. A result also ends (`hasMore`) where its
   * cells pass 32 MiB together.
   */
  truncate: z.number().int().min(1).max(16_777_216).default(1_048_576),
  /** Names this run for `execute/cancel` when there is no `tab`. */
  runId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
  /**
   * Also count the rows of each paged result (`EngineStatementResult.total`): the statement is run
   * a second time inside a counting query. For a statement that reads; never for one that changes.
   */
  count: z.boolean().default(false),
  /**
   * A script a person ran in the query console: once it has run without an error it is added to
   * their query history (GET sql/history), as phpMyAdmin does. Pages that run statements of their
   * own leave it off.
   */
  history: z.boolean().default(false),
})
export type EngineExecuteRequest = z.input<typeof EngineExecuteRequest>

/** One tabular result of a unit that returned several (a T-SQL batch, a procedure). Read-only. */
export interface EngineResultSet {
  columns: ColumnMeta[]
  rows: EngineCell[][]
  /** More rows exist beyond `rows`. */
  hasMore: boolean
  /** As `EngineStatementResult.truncated`. */
  truncated?: Array<[number, number]>
}

/**
 * What the server said while a unit ran, one entry per thing said, in its order (capability
 * `query.messages`):
 * - `info`, `warning`: what the script printed or the server remarked. `label` is the heading the
 *   engine's own tools print over it, when they print one.
 * - `error`: a failure. The unit may have gone on after it. `line` is the 1-based line within the
 *   unit and `scriptLine` within the script; both null when the server named none or the line is
 *   of something else (the body of a procedure, named in `label`).
 * - `affected`: a statement that returned no rows changed this many.
 * - `result`: a tabular result came here. `set` counts the unit's results from 0: the last one is
 *   `columns`/`rows` of the statement result, those before it are `earlier[set]`.
 */
export type EngineMessage =
  | { kind: 'info' | 'warning'; text: string; code?: string; label?: string }
  | {
      kind: 'error'
      text: string
      code?: string
      label?: string
      line: number | null
      scriptLine?: number | null
    }
  | { kind: 'affected'; rows: number }
  | { kind: 'result'; set: number; rows: number; hasMore: boolean }

export interface EngineStatementResult {
  /** Position in the script. */
  index: number
  /** Which run of the unit this is, from 1, when the script repeats it (`GO 5`); absent otherwise. */
  run?: number
  /** The statement as written; `start` and `end` are its offsets in the script (UTF-16 code units). */
  text: string
  start: number
  end: number
  /** The command as the engine spells it (SQL: the first keyword, upper case); '' when the engine has no language port. */
  type: string
  effect: 'read' | 'data' | 'structure' | 'session' | 'other'
  /** The object tree may have changed. */
  reloads: boolean
  /** False when the unit that ran may hold several statements (a T-SQL batch): `StatementInfo.single`. */
  single: boolean
  /** The statement was run with the request's limit and offset. */
  paged: boolean
  /** null when the statement returned no rows, and for a result of documents. */
  columns: ColumnMeta[] | null
  rows: EngineCell[][]
  /** The result as documents (an engine without fixed columns), under the same limit; null for a result of rows. */
  documents: Record<string, EngineCell>[] | null
  /** More rows exist beyond `rows` (the limit, or the server's own cap). */
  hasMore: boolean
  /**
   * With the capability `query.messages`, when the unit returned several tabular results: those
   * before the last, in order. `columns`/`rows` are the last one. Absent otherwise: an engine
   * without the capability answers the last result only.
   */
  earlier?: EngineResultSet[]
  /** Results the unit returned beyond the hundred an answer carries; absent when none. */
  resultsDropped?: number
  /**
   * With the capability `query.messages`: what the server said, in its order, the unit's errors
   * among them (`error` below is the first). Absent for an engine without the capability, whose
   * messages are `message` and `notices`.
   */
  messages?: EngineMessage[]
  /**
   * The cells that were cut to the request's `truncate`, as `[row, column]`; absent when none was.
   * A cut cell holds the beginning of its value and must not be written back as the value.
   */
  truncated?: Array<[number, number]>
  /**
   * With the request's `count`, for a paged result: all its rows, counted. null when it was not
   * asked for, the statement was not paged, or the count failed (`totalError`).
   */
  total?: number | null
  totalError?: EngineError | null
  /**
   * Set when the rows are records of one container whose key is among the columns: `ids[i]` is the
   * RecordToken of `rows[i]` (null when it cannot be addressed), for `…/changes` of that container.
   */
  editable: { container: { server: number; path: RefPath }; ids: (RecordToken | null)[] } | null
  affected: number | null
  message: string | null
  ms: number
  notices: { level: 'info' | 'warning'; message: string; code?: string }[]
  /**
   * `position` is the zero-based offset in `text`; `scriptPosition` the same in the script. Both
   * null when the server names no offset. `line` is the 1-based line in `text` for an engine whose
   * server names a line instead; `scriptLine` is the line of the error in the script whenever a
   * place is known, by either.
   */
  error: (EngineError & { scriptPosition: number | null; scriptLine: number | null }) | null
}

export interface EngineExecuteResponse {
  statements: EngineStatementResult[]
  /** Statements of the script that were not run because one before them failed. */
  skipped: number
  /** After the run; null when the engine does not know (capability `query.transactionStatus`). */
  transaction: 'idle' | 'open' | 'failed' | null
  /** The tab whose session ran it; null when the run used a pooled session. */
  tab: string | null
  /**
   * When the tab's session ends if nothing uses it until then (ISO 8601); an open transaction is
   * rolled back with it. Later with an open transaction than without. Null without a tab's session.
   */
  idleExpiresAt?: string | null
  /**
   * The connection broke during the run (a statement's error is of kind `connection`): the tab's
   * session is gone with its temporary tables and settings, and the next run starts another.
   */
  sessionLost?: boolean
  /** With `sessionLost`: the session had a transaction open, which the server rolled back. */
  transactionLost?: boolean
  /**
   * With `sessionLost`: 'cancel' when the session did not break but was ended to stop the statement
   * that was running (an engine whose `EngineDescriptor.cancel` is 'session'). The statements
   * after the stopped one were not run (`skipped`).
   */
  sessionLostBy?: 'cancel'
}

/**
 * POST execute/keep-alive (EngineCloseRequest): the state of a tab's session, which is kept for
 * another idle period. It opens none: `alive` is false for a tab that holds no session.
 * `expired` is set when the session was ended for being idle while a transaction was open and no
 * request of the tab has been told yet (the next `execute` answers CONSOLE_EXPIRED).
 */
export interface EngineKeepAliveResponse {
  alive: boolean
  transaction: 'idle' | 'open' | 'failed' | null
  idleExpiresAt: string | null
  expired: boolean
}

/** POST execute/cancel: stops what a tab (or a run) is executing. */
export const EngineCancelRequest = z
  .object({
    tab: z.string().max(64).optional(),
    runId: z.string().max(64).optional(),
  })
  .refine((v) => v.tab !== undefined || v.runId !== undefined, { message: 'tab or runId is needed' })
export type EngineCancelRequest = z.infer<typeof EngineCancelRequest>
export interface EngineCancelResponse {
  /** False: nothing of that name is running. */
  cancelled: boolean
}

/** POST execute/close: ends a tab's session; an open transaction is rolled back. */
export const EngineCloseRequest = z.object({ tab: z.string().max(64) })
export type EngineCloseRequest = z.infer<typeof EngineCloseRequest>

// ── answers that are the engine model itself ───────────────────────────────────────────────────

export type {
  BrowsePage as EngineBrowsePage,
  CompletionSchema as EngineCompletionSchema,
  ContainerDescription as EngineContainerDescription,
  Count as EngineCount,
  InsertForm as EngineInsertForm,
  TreeNode as EngineTreeNode,
  TypeInfo as EngineTypeInfo,
}
export const isEngineCell = isCell

// ── recently opened and favourite objects ──────────────────────────────────────────────────────

/**
 * An object a person opened or marked: its reference, and what a list shows without asking the
 * server again. Kept per server and login by this application, never in the database server, so
 * it is the same for every engine.
 */
export const EngineMark = z.object({
  path: RefPath.min(1),
  /** The kind of the object, as a tree node carries it. */
  kind: z.string().min(1).max(64),
  label: z.string().min(1).max(256),
  /** A key of TREE_ICONS. */
  icon: z.string().max(64).optional(),
})
export type EngineMark = z.infer<typeof EngineMark>

/** POST marks/favorites: `on` adds the object, otherwise it is taken off the list. */
export const EngineFavoriteRequest = EngineMark.extend({ on: z.boolean().default(true) })
export type EngineFavoriteRequest = z.infer<typeof EngineFavoriteRequest>

/** PUT marks/favorites: the whole list, in the order the person gave it. */
export const EngineFavoritesRequest = z.object({ favorites: z.array(EngineMark).max(200) })
export type EngineFavoritesRequest = z.infer<typeof EngineFavoritesRequest>

export interface EngineMarks {
  /** Newest first. */
  recent: EngineMark[]
  favorites: EngineMark[]
  /** The most each list keeps (NumRecentTables, NumFavoriteTables); 0 turns a list off. */
  limits: { recent: number; favorites: number }
  /** Whether the lists outlive the session (a local store is configured). */
  persistent: boolean
}
