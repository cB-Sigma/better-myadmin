import { type Cell as EngineCell, type EngineError, isCell } from '@bettermyadmin/engine-api'
import { z } from 'zod'
import { EngineNativeQuery, RefPath } from './engine.ts'

/**
 * The engine-neutral API, second part: administration (accounts and privileges, activity,
 * settings, status, maintenance, query plans, replication) and the object kinds an engine has a
 * create, alter and drop form for. See engine.ts for the first part and engine-transfer.ts for
 * export and import.
 *
 * Every route is guarded by a capability of the connection; without it the answer is UNSUPPORTED.
 * Whatever changes something has a preview route that returns the statements and runs nothing; the
 * route that applies returns the statements it ran. A secret (a password) is masked in both.
 *
 * The shapes of the answers are those of packages/engine-api (AccountSummary, PrivilegeReport,
 * ResultTable, SettingRow, StatusSnapshot, MaintenanceOperation, ExplainResult, ObjectKindSpec, …),
 * which the web app imports from there; what is engine-specific in them is under `native` or is
 * described by the `PropertySpec`s the same API returns.
 *
 * Paths (below /api/servers/:s; `[db]` is an optional `databases/:db/` prefix that chooses the
 * database the statements run in):
 *
 *   GET  accounts                                                             → EngineAccountsResponse
 *   GET  accounts/one?name=                              EngineAccountQuery   → EngineAccountResponse
 *   POST accounts/changes/preview                        EngineAccountChangeRequest → EngineStatements
 *   POST accounts/changes                                EngineAccountChangeRequest → EngineStatements
 *   POST accounts/own-password                           EngineOwnPasswordRequest → { ok: true }
 *   GET  [db]accounts/grants?account=                    EngineGrantsQuery    → ResultTable
 *   GET  [db]accounts/default-privileges                                      → EngineDefaultPrivileges
 *   GET  [db]accounts/grantees                                                → EngineGrantees
 *   GET  [db]jobs/one?id=                                EngineJobQuery       → EngineJobDetail
 *   POST [db]privileges                                  EnginePrivilegesRequest → PrivilegeReport
 *   GET  activity                                                             → EngineActivityResponse
 *   GET  activity/locks                                                       → ResultTable
 *   POST activity/cancel | activity/terminate            EngineSignalRequest  → { ok: true }
 *   GET  [db]settings                                                         → EngineSettingsResponse
 *   GET  settings/stored                                                      → EngineStoredSettings
 *   POST [db]settings/preview                            EngineSettingRequest → EngineStatements
 *   POST [db]settings/apply                              EngineSettingRequest → EngineStatements
 *   POST settings/reload                                                      → { ok: true }
 *   GET  status                                                               → StatusSnapshot
 *   GET  status/databases                                                     → ResultTable
 *   GET  status/charts                                                        → {charts: StatusChart[]}
 *   GET  status/advisor                                                       → {findings: AdvisorFinding[]}
 *   GET  [db]status/statements                           EngineStatementsQuery → EngineTopStatements
 *   GET  databases/:db[/schemas/:schema]/maintenance                          → ResultTable
 *   POST databases/:db/maintenance/operations            EngineRefRequest     → EngineMaintenanceOperations
 *   POST databases/:db/maintenance/preview               EngineMaintenanceRequest → EngineStatements
 *   POST databases/:db/maintenance/run                   EngineMaintenanceRequest → EngineMaintenanceResult
 *   GET  [db]explain/options                                                  → EngineOptionSpecs
 *   POST [databases/:db[/schemas/:schema]/]explain       EngineExplainRequest → EngineExplainResponse
 *   GET  [db]replication                                                      → ReplicationReport
 *   GET  [db]objects/kinds                                                    → EngineObjectKinds
 *   POST [db]objects/list                                EngineObjectListRequest → EngineObjectList
 *   POST [db]objects/properties                          EngineRefRequest     → ObjectProperties
 *   POST [db]objects/definition                          EngineRefRequest     → EngineStatements
 *   POST [db]objects/statement                           EngineObjectStatementRequest → EngineStatements
 *   POST [db]objects/parts                               EngineObjectPartsRequest → EngineObjectParts
 *   POST [db]objects/dependencies                        EngineRefRequest     → EngineObjectDependencies
 *   POST [db]objects/changes/preview                     EngineObjectChangeRequest → EngineStatements
 *   POST [db]objects/changes                             EngineObjectChangeRequest → EngineStatements
 *   POST [db]objects/copy/options                        EngineRefRequest → EngineCopyOptions
 *   POST [db]objects/copy/preview                        EngineObjectCopyRequest → EngineCopyResult
 *   POST [db]objects/copy                                EngineObjectCopyRequest → EngineCopyResult
 *   POST [db]objects/empty/preview                       EngineRefRequest → EngineStatements
 *   POST [db]objects/empty                               EngineRefRequest → EngineStatements
 *   POST [db]objects/normalize/facts                     EngineRefRequest → EngineNormalizeFacts
 *   POST [db]objects/normalize/dependencies              EngineRefRequest → EngineNormalizeDependencies
 *   POST [db]objects/normalize/preview                   EngineNormalizeRequest → EngineStatements
 *   POST [db]objects/normalize                           EngineNormalizeRequest → EngineStatements
 */

/** A cell of the engine's data model (text, null, or a tagged object). */
export const EngineCellValue = z.custom<EngineCell>((v) => isCell(v), { message: 'not a cell' })

/** Values of the fields a `PropertySpec[]` described, by name. */
export const EngineOptionValues = z
  .record(z.string().min(1).max(128), EngineCellValue)
  .refine((v) => Object.keys(v).length <= 256, { message: 'too many options' })
export type EngineOptionValues = z.infer<typeof EngineOptionValues>

/** The statements of a change: what a preview shows and what an apply ran. */
export interface EngineStatements {
  statements: EngineNativeQuery[]
}

export const EngineRefRequest = z.object({ ref: RefPath })
export type EngineRefRequest = z.infer<typeof EngineRefRequest>

/**
 * A statement the engine writes about an object and does not run: `invoke` a routine with these
 * values (in the order of its input arguments; `{default: true}` leaves one to its declared
 * default), `refresh` a stored query result, or `select` the records of a record container (what
 * the query page starts with on a table's page).
 */
export const EngineObjectStatementRequest = z.object({
  ref: RefPath,
  action: z.enum(['invoke', 'refresh', 'select']),
  values: z
    .array(
      z.union([
        z.object({ value: z.string().max(1_000_000).nullable() }).strict(),
        z.object({ default: z.literal(true) }).strict(),
      ]),
    )
    .max(200)
    .optional(),
})
export type EngineObjectStatementRequest = z.infer<typeof EngineObjectStatementRequest>

/**
 * A definition kept as text and the parts of its form (`PropertySpec.parts`), one way or the other:
 * with `text`, the answer has its `parts`, or null when the engine could not write the same text
 * back from parts; with `parts`, the answer has the `text` they make. Nothing is run.
 */
export const EngineObjectPartsRequest = z.union([
  z
    .object({
      kind: z.string().min(1).max(64),
      property: z.string().min(1).max(128),
      text: z.string().max(4 * 1024 * 1024),
    })
    .strict(),
  z
    .object({
      kind: z.string().min(1).max(64),
      property: z.string().min(1).max(128),
      parts: z
        .record(z.string().max(128), z.unknown())
        .refine((v) => JSON.stringify(v).length <= 4 * 1024 * 1024, { message: 'too large' }),
      /** What the form calls a new object whose text names it, and the namespace it is made in. */
      named: z
        .object({ name: z.string().max(1024), namespace: z.string().max(1024).optional() })
        .strict()
        .optional(),
    })
    .strict(),
])
export type EngineObjectPartsRequest = z.infer<typeof EngineObjectPartsRequest>
export interface EngineObjectParts {
  /** With a request that sent `text`. */
  parts?: Record<string, unknown> | null
  /** With a request that sent `parts`. */
  text?: string
}

// ── accounts and privileges ────────────────────────────────────────────────────────────────────

/** An object of the engine's own shape, with the member that names its kind. Checked by the engine. */
const tagged = z
  .record(z.string().max(128), z.unknown())
  .refine((v) => typeof v.kind === 'string' && v.kind !== '' && v.kind.length <= 64, {
    message: 'kind: a name is needed',
  })
  // the engine reads every member; the limit is on what is parsed at all
  .refine((v) => JSON.stringify(v).length <= 1024 * 1024, { message: 'too large' })

const AccountName = z.string().min(1).max(1024)

export const EngineAccountQuery = z.object({ name: AccountName })
export type EngineAccountQuery = z.infer<typeof EngineAccountQuery>

/** A change of accounts, memberships or privileges; `kind` is one of `changeKinds`. */
export const EngineAccountChangeRequest = z.object({ change: tagged })
export type EngineAccountChangeRequest = z.infer<typeof EngineAccountChangeRequest>

export const EngineOwnPasswordRequest = z.object({ password: z.string().min(1).max(4096) })
export type EngineOwnPasswordRequest = z.infer<typeof EngineOwnPasswordRequest>

/** Without `account`: the grants to everyone (PostgreSQL: PUBLIC). */
export const EngineGrantsQuery = z.object({ account: AccountName.optional() })
export type EngineGrantsQuery = z.infer<typeof EngineGrantsQuery>

/**
 * What the privileges are read of: `target` in the engine's shape, or `ref`, an object of the tree
 * (a database, a schema, a table, a column, a routine named with its arguments, a type). With
 * `ref` the report carries the `target` the engine made of it, for the changes that follow.
 */
export const EnginePrivilegesRequest = z
  // an empty `ref` is the server: its privileges where the engine has server-level ones
  .object({ target: tagged.optional(), ref: RefPath.optional() })
  .refine((v) => (v.target === undefined) !== (v.ref === undefined), {
    message: 'target or ref: one of them is needed',
  })
export type EnginePrivilegesRequest = z.infer<typeof EnginePrivilegesRequest>

export interface EngineAccountsResponse {
  accounts: { name: string; canLogin: boolean | null; native: Record<string, unknown> }[]
  /** The kinds of change the engine takes; empty when its account pages only read. */
  changeKinds: string[]
  /** Every kind the engine has, whatever the account of the connection may do. */
  allChangeKinds?: string[]
  /** The account of the connection. */
  current: string
  /** The engine has privileges on the server itself (SQL Server: GRANT ... TO a login; revision 6). */
  serverPrivileges?: boolean
  /**
   * The attributes of the role model the engine has (revision 6); absent: those of PostgreSQL.
   * The pages offer no field and no flag outside it.
   */
  attributes?: string[]
  /**
   * The engine says who a privilege can go to (`GET [db]accounts/grantees`; SQL Server: the users
   * and roles of a database). Absent: the accounts are the grantees.
   */
  grantees?: boolean
}
/** Who a privilege can be granted to: the logins and roles of the server, or the database's users and roles. */
export interface EngineGrantees {
  grantees: string[]
}
export interface EngineAccountResponse {
  account: { name: string; canLogin: boolean | null; native: Record<string, unknown> } | null
}
export interface EngineDefaultPrivileges {
  entries: unknown[]
  /** The classes of future object a default privilege is set for, each with what can be granted. */
  classes?: {
    key: string
    label: string
    targetKind: string
    privileges: string[]
    perNamespace: boolean
  }[]
}

/** The namespace whose objects a grant on many objects can name. */
export const EngineGrantableQuery = z.object({ schema: z.string().min(1).max(1024) })
export type EngineGrantableQuery = z.infer<typeof EngineGrantableQuery>

/** The objects of a namespace a grant on many objects can name, with what each kind can be granted. */
export interface EngineGrantableObjects {
  kinds: { kind: string; label: string; privileges: string[]; wholeKind: string | null }[]
  objects: { target: { kind: string } & Record<string, unknown>; name: string; type: string }[]
  truncated: boolean
}

// ── scheduled jobs ─────────────────────────────────────────────────────────────────────────────

export interface EngineJobsResponse {
  jobs: {
    id: string
    name: string | null
    schedule: string
    /** What runs, with any password hidden. */
    command: string
    database: string
    user: string
    active: boolean
  }[]
  /** The kinds of change the engine takes. */
  changeKinds: string[]
  /** `steps`: jobs of steps and schedules (SQL Server Agent); absent: one schedule and one command. */
  model?: 'command' | 'steps'
  /** Why jobs will not run as things are (the Agent is off), or absent. */
  notice?: string
}

export const EngineJobQuery = z.object({ id: z.string().min(1).max(64) })
export type EngineJobQuery = z.infer<typeof EngineJobQuery>

/** One job of the `steps` model: `JobDetail` of the engine interface. */
export interface EngineJobDetail {
  job: EngineJobsResponse['jobs'][number]
  description: string | null
  category: string | null
  steps: {
    id: number
    name: string
    subsystem: string
    database: string | null
    command: string
    onSuccess: string
    onFailure: string
    retries: number
  }[]
  schedules: {
    id: string
    name: string
    enabled: boolean
    description: string
    spec: Record<string, unknown> | null
    next: string | null
  }[]
  lastRun: { status: string; at: string | null } | null
  running: boolean
}

export const EngineJobRunsQuery = z.object({
  // a number (pg_cron) or a uniqueidentifier (SQL Server Agent)
  job: z
    .string()
    .regex(
      /^(?:[1-9][0-9]{0,18}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})$/,
    )
    .optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(50),
})
export type EngineJobRunsQuery = z.infer<typeof EngineJobRunsQuery>

export interface EngineJobRunsResponse {
  runs: {
    job: string
    run: string
    status: string
    start: string | null
    end: string | null
    message: string | null
    database: string | null
    user: string | null
  }[]
  total: number
}

/** A change of scheduled jobs; `kind` is one of `changeKinds`. */
export const EngineJobChangeRequest = z.object({ change: tagged })
export type EngineJobChangeRequest = z.infer<typeof EngineJobChangeRequest>

// ── activity ───────────────────────────────────────────────────────────────────────────────────

export const EngineSignalRequest = z.object({ id: z.string().min(1).max(64) })
export type EngineSignalRequest = z.infer<typeof EngineSignalRequest>

export interface EngineActivityResponse {
  columns: unknown[]
  rows: EngineCell[][]
  /** The column whose value `activity/cancel` and `activity/terminate` take. */
  idColumn: number
  /** Which of the two the connection may ask for. */
  can: { cancel: boolean; terminate: boolean; locks: boolean }
}

// ── settings ───────────────────────────────────────────────────────────────────────────────────

/**
 * Where a value is written: the server's configuration, or stored for a database and/or an account.
 * A session's own settings belong to a console tab (`SET`), not to this API: a pooled connection
 * keeps nothing.
 */
export const EngineSettingScope = z.discriminatedUnion('level', [
  z.object({ level: z.literal('system') }),
  z.object({
    level: z.literal('stored'),
    database: z.string().min(1).max(1024).nullable(),
    account: AccountName.nullable(),
  }),
])
export type EngineSettingScope = z.infer<typeof EngineSettingScope>

/** `value` null: back to what the scope would have without the change. */
export const EngineSettingRequest = z.object({
  name: z.string().min(1).max(256),
  value: z.string().max(65_536).nullable(),
  scope: EngineSettingScope.optional(),
})
export type EngineSettingRequest = z.infer<typeof EngineSettingRequest>

export interface EngineSettingsResponse {
  settings: unknown[]
  /** The scopes `settings/apply` takes on this server, the default first; empty: read only. */
  scopes: ('system' | 'stored')[]
  canReload: boolean
}
export interface EngineStoredSettings {
  stored: { database: string | null; account: string | null; name: string; value: string }[]
}

// ── status ─────────────────────────────────────────────────────────────────────────────────────

export const EngineStatementsQuery = z.object({
  orderBy: z.string().min(1).max(64).optional(),
  limit: z.preprocess(
    (v) => (v === undefined || v === '' ? 50 : Number(v)),
    z.number().int().min(1).max(500),
  ),
})
export type EngineStatementsQuery = z.infer<typeof EngineStatementsQuery>

export interface EngineTopStatements {
  /** What `orderBy` takes. */
  orders: string[]
  /** Null when the server does not collect statement statistics. */
  table: { columns: unknown[]; rows: EngineCell[][] } | null
}

// ── maintenance ────────────────────────────────────────────────────────────────────────────────

export const EngineMaintenanceRequest = z.object({
  ref: RefPath,
  operation: z.string().min(1).max(64),
  options: EngineOptionValues.optional(),
})
export type EngineMaintenanceRequest = z.infer<typeof EngineMaintenanceRequest>

export interface EngineMaintenanceOperations {
  operations: { id: string; label: string; options?: unknown[] }[]
}
export interface EngineMaintenanceResult {
  statement: EngineNativeQuery | null
  ok: boolean
  /** What the server said while it worked (VACUUM VERBOSE prints its report as notices). */
  notices: { level: 'info' | 'warning'; message: string; code?: string }[]
  /** A table the operation answered with, when it did. */
  table: { columns: unknown[]; rows: EngineCell[][] } | null
  message: string | null
  ms: number
  error: EngineError | null
}

// ── query plans ────────────────────────────────────────────────────────────────────────────────

/** The form fields of a set of options (`PropertySpec[]` of packages/engine-api). */
export interface EngineOptionSpecs {
  options: unknown[]
}

export const EngineExplainRequest = z.object({
  query: EngineNativeQuery.omit({ params: true }),
  /** Run the statement and report what happened; a statement that changes data leaves nothing behind. */
  analyze: z.boolean().default(false),
  options: EngineOptionValues.optional(),
  /** Only the statement that would be sent. */
  preview: z.boolean().default(false),
})
export type EngineExplainRequest = z.infer<typeof EngineExplainRequest>

export interface EngineExplainResponse {
  /** The statement that was (or would be) sent; null when the engine cannot say. */
  statement: EngineNativeQuery | null
  /** `ExplainResult` of packages/engine-api; null for a preview. */
  result: unknown | null
}

// ── object kinds ───────────────────────────────────────────────────────────────────────────────

const Properties = z.object({
  kind: z.string().min(1).max(64),
  values: EngineOptionValues,
})

export const EngineObjectListRequest = z.object({ parent: RefPath, kind: z.string().min(1).max(64) })
export type EngineObjectListRequest = z.infer<typeof EngineObjectListRequest>

/** create (`before` null), alter, or drop (`after` null). */
export const EngineObjectChangeRequest = z
  .object({
    ref: RefPath.min(1),
    before: Properties.nullable(),
    after: Properties.nullable(),
    /** Values of the kind's `createOptions` or `dropOptions`. */
    options: EngineOptionValues.optional(),
  })
  .refine((v) => v.before !== null || v.after !== null, { message: 'a change creates, alters or drops' })
export type EngineObjectChangeRequest = z.infer<typeof EngineObjectChangeRequest>

/** A copy of a record container or a database (`ObjectCopy` of packages/engine-api). */
export const EngineObjectCopyRequest = z.object({
  source: RefPath.min(1),
  target: RefPath.min(1),
  content: z.enum(['structure', 'data', 'structure_and_data']),
  /** Values of the `copyOptions` of the source. */
  options: EngineOptionValues.optional(),
})
export type EngineObjectCopyRequest = z.infer<typeof EngineObjectCopyRequest>

export interface EngineCopyOptions {
  /** `PropertySpec[]` of packages/engine-api. */
  options: unknown[]
  /** The contents the engine copies this object with. */
  contents: ('structure' | 'data' | 'structure_and_data')[]
}

/**
 * The statements of a copy. `byDump`: the copy goes, or went, through the dump of the source
 * loaded into the target, which the statements do not show (a database another connection is
 * using, a database's structure only, a table into another database).
 */
export interface EngineCopyResult extends EngineStatements {
  byDump: boolean
}

const FieldNames = z.array(z.string().min(1)).max(64)

/** A step of the normalization wizard (`NormalizationStep` of packages/engine-api); `ref` is the table. */
export const EngineNormalizeRequest = z.object({
  ref: RefPath.min(1),
  step: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('move-group'),
      key: FieldNames,
      group: FieldNames.min(1),
      target: z.string().min(1),
      field: z.string().min(1),
    }),
    z.object({
      kind: z.literal('split'),
      key: FieldNames.min(1),
      dependents: FieldNames.min(1),
      target: z.string().min(1),
    }),
  ]),
})
export type EngineNormalizeRequest = z.infer<typeof EngineNormalizeRequest>

export interface EngineNormalizeFacts {
  primaryKey: string[]
}
export interface EngineNormalizeDependencies {
  dependencies: { determinant: string[]; dependents: string[] }[]
}

export interface EngineObjectKinds {
  /** `ObjectKindSpec[]` of packages/engine-api. */
  kinds: unknown[]
}
export interface EngineObjectList {
  /** `ObjectSummary[]` of packages/engine-api. */
  objects: unknown[]
}
export interface EngineObjectDependencies {
  dependsOn: { server: number; path: RefPath }[]
  dependents: { server: number; path: RefPath }[]
}
