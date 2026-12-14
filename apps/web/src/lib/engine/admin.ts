import type {
  EngineAccountResponse,
  EngineAccountsResponse,
  EngineActivityResponse,
  EngineBulkImportResponse,
  EngineCompression,
  EngineCopyOptions,
  EngineCopyResult,
  EngineDefaultPrivileges,
  EngineExplainResponse,
  EngineExportTicket,
  EngineGrantableObjects,
  EngineGrantees,
  EngineImportEvent,
  EngineJobDetail,
  EngineJobRunsResponse,
  EngineJobsResponse,
  EngineMaintenanceOperations,
  EngineMaintenanceResult,
  EngineNormalizeDependencies,
  EngineNormalizeFacts,
  EngineNormalizeRequest,
  EngineObjectDependencies,
  EngineObjectParts,
  EngineSettingsResponse,
  EngineStatements,
  EngineStoredSettings,
  EngineTransferOptions,
} from '@bettermyadmin/contracts'
import {
  type Cell,
  type ColumnMeta,
  type ObjectRef,
  type PropertySpec,
  refDatabase,
} from '@bettermyadmin/engine-api'
import type {
  AdvisorFinding,
  BulkFormat,
  ExplainResult,
  MaintenanceOperation,
  ObjectKindSpec,
  ObjectProperties,
  ObjectSummary,
  PrivilegeReport,
  ReplicationReport,
  ResultTable,
  SettingRow,
  StatusChart,
  StatusSnapshot,
} from '@bettermyadmin/engine-api/server'
import { call, callBody, callText } from '../api.ts'
import { containerPath, engineApi, nsPath } from './api.ts'

/**
 * The administration and transfer parts of the engine-neutral API
 * (packages/contracts/src/engine-admin.ts, engine-transfer.ts): accounts and privileges, activity,
 * settings, status, maintenance, query plans, replication, the object kinds an engine has forms
 * for, export and import. The answers are the engine ports' shapes.
 */

const enc = encodeURIComponent

/** `/servers/1[/databases/shop]`: the database a statement runs in, when the ref names one. */
export function dbPrefix(ref: ObjectRef): string {
  const db = refDatabase(ref)
  return `/servers/${ref.server}${db === null ? '' : `/databases/${enc(db)}`}`
}

const qs = (params: Record<string, string | number | undefined>): string => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') p.set(k, String(v))
  const s = p.toString()
  return s === '' ? '' : `?${s}`
}

export type OptionValues = Record<string, Cell>
export interface Statement {
  language: string
  text: string
}
export interface CellTable {
  columns: ColumnMeta[]
  rows: Cell[][]
}
/** `EngineMaintenanceResult` with its table typed. */
export type EngineMaintenanceRun = Omit<EngineMaintenanceResult, 'table'> & { table: CellTable | null }
export type Account = EngineAccountsResponse['accounts'][number]
export type SettingScopeValue =
  | { level: 'system' }
  | { level: 'stored'; database: string | null; account: string | null }

export const adminApi = {
  // accounts and privileges
  accounts: (server: number) => call<EngineAccountsResponse>('GET', `/servers/${server}/accounts`),
  account: (server: number, name: string) =>
    call<EngineAccountResponse>('GET', `/servers/${server}/accounts/one${qs({ name })}`),
  /**
   * A change of accounts, memberships or privileges, previewed or made. With a database in `scope`
   * the statements run there: a grant on its objects, its default privileges, what a role owns in it.
   */
  previewAccountChange: (scope: ObjectRef, change: object) =>
    call<EngineStatements>('POST', `${dbPrefix(scope)}/accounts/changes/preview`, { change }),
  applyAccountChange: (scope: ObjectRef, change: object) =>
    call<EngineStatements>('POST', `${dbPrefix(scope)}/accounts/changes`, { change }),
  /** Who a privilege can be granted to, where the engine says so (revision 6). */
  grantees: (scope: ObjectRef) => call<EngineGrantees>('GET', `${dbPrefix(scope)}/accounts/grantees`),
  ownPassword: (server: number, password: string) =>
    call<{ ok: true }>('POST', `/servers/${server}/accounts/own-password`, { password }),
  grantsTo: (scope: ObjectRef, account: string | null) =>
    call<ResultTable>('GET', `${dbPrefix(scope)}/accounts/grants${qs({ account: account ?? undefined })}`),
  /** The objects of a schema a grant on many objects can name, with what each kind can be granted. */
  grantable: (scope: ObjectRef, schema: string) =>
    call<EngineGrantableObjects>('GET', `${dbPrefix(scope)}/accounts/grantable${qs({ schema })}`),
  // scheduled jobs (pg_cron): at the server or in a database of the path
  jobs: (scope: ObjectRef) => call<EngineJobsResponse>('GET', `${dbPrefix(scope)}/jobs`),
  jobRuns: (scope: ObjectRef, q: { job?: string; offset: number; limit: number }) =>
    call<EngineJobRunsResponse>(
      'GET',
      `${dbPrefix(scope)}/jobs/runs${qs({ job: q.job, offset: String(q.offset), limit: String(q.limit) })}`,
    ),
  /** One job with its steps and schedules (jobs of the `steps` model). */
  job: (scope: ObjectRef, id: string) =>
    call<EngineJobDetail>('GET', `${dbPrefix(scope)}/jobs/one${qs({ id })}`),
  previewJobChange: (scope: ObjectRef, change: object) =>
    call<EngineStatements>('POST', `${dbPrefix(scope)}/jobs/changes/preview`, { change }),
  applyJobChange: (scope: ObjectRef, change: object) =>
    call<EngineStatements>('POST', `${dbPrefix(scope)}/jobs/changes`, { change }),
  defaultPrivileges: (scope: ObjectRef) =>
    call<EngineDefaultPrivileges>('GET', `${dbPrefix(scope)}/accounts/default-privileges`),
  /** The privileges of an object of the tree; `target` is what the engine made of it, for the changes that follow. */
  privileges: (ref: ObjectRef) =>
    call<PrivilegeReport & { target: { kind: string } & Record<string, unknown> }>(
      'POST',
      `${dbPrefix(ref)}/privileges`,
      { ref: ref.path },
    ),

  // activity
  activity: (server: number) => call<EngineActivityResponse>('GET', `/servers/${server}/activity`),
  locks: (server: number) => call<ResultTable>('GET', `/servers/${server}/activity/locks`),
  signal: (server: number, what: 'cancel' | 'terminate', id: string) =>
    call<{ ok: true }>('POST', `/servers/${server}/activity/${what}`, { id }),

  // settings
  settings: async (scope: ObjectRef) => {
    const r = await call<EngineSettingsResponse>('GET', `${dbPrefix(scope)}/settings`)
    return { ...r, settings: r.settings as SettingRow[] }
  },
  storedSettings: (server: number) => call<EngineStoredSettings>('GET', `/servers/${server}/settings/stored`),
  previewSetting: (
    scope: ObjectRef,
    req: { name: string; value: string | null; scope?: SettingScopeValue },
  ) => call<EngineStatements>('POST', `${dbPrefix(scope)}/settings/preview`, req),
  applySetting: (scope: ObjectRef, req: { name: string; value: string | null; scope?: SettingScopeValue }) =>
    call<EngineStatements>('POST', `${dbPrefix(scope)}/settings/apply`, req),
  reloadSettings: (server: number) => call<{ ok: true }>('POST', `/servers/${server}/settings/reload`, {}),

  // status
  status: (server: number) => call<StatusSnapshot>('GET', `/servers/${server}/status`),
  statusCharts: async (server: number) =>
    (await call<{ charts: StatusChart[] }>('GET', `/servers/${server}/status/charts`)).charts,
  advisor: async (server: number) =>
    (await call<{ findings: AdvisorFinding[] }>('GET', `/servers/${server}/status/advisor`)).findings,
  statusDatabases: (server: number) => call<ResultTable>('GET', `/servers/${server}/status/databases`),
  topStatements: (scope: ObjectRef, orderBy?: string, limit = 50) =>
    call<{ orders: string[]; table: CellTable | null }>(
      'GET',
      `${dbPrefix(scope)}/status/statements${qs({ orderBy, limit })}`,
    ),
  replication: (scope: ObjectRef) => call<ReplicationReport>('GET', `${dbPrefix(scope)}/replication`),

  // maintenance (always inside a database)
  maintenanceOverview: (ns: ObjectRef) => call<ResultTable>('GET', `${nsPath(ns)}/maintenance`),
  maintenanceOperations: async (ref: ObjectRef) => {
    const r = await call<EngineMaintenanceOperations>('POST', `${dbPrefix(ref)}/maintenance/operations`, {
      ref: ref.path,
    })
    return r.operations as MaintenanceOperation[]
  },
  maintenancePreview: (ref: ObjectRef, operation: string, options: OptionValues) =>
    call<EngineStatements>('POST', `${dbPrefix(ref)}/maintenance/preview`, {
      ref: ref.path,
      operation,
      options,
    }),
  maintenanceRun: (ref: ObjectRef, operation: string, options: OptionValues) =>
    call<EngineMaintenanceRun>('POST', `${dbPrefix(ref)}/maintenance/run`, {
      ref: ref.path,
      operation,
      options,
    }),

  // query plans
  explainOptions: async (scope: ObjectRef) =>
    (await call<{ options: unknown[] }>('GET', `${dbPrefix(scope)}/explain/options`))
      .options as PropertySpec[],
  explain: async (
    ns: ObjectRef,
    req: { query: Statement; analyze: boolean; options?: OptionValues; preview?: boolean },
  ) => {
    const r = await call<EngineExplainResponse>('POST', `${nsPath(ns)}/explain`, req)
    return { statement: r.statement as Statement | null, result: r.result as ExplainResult | null }
  },

  // object kinds
  objectKinds: async (scope: ObjectRef) =>
    (await call<{ kinds: unknown[] }>('GET', `${dbPrefix(scope)}/objects/kinds`)).kinds as ObjectKindSpec[],
  objectList: async (parent: ObjectRef, kind: string) =>
    (
      await call<{ objects: unknown[] }>('POST', `${dbPrefix(parent)}/objects/list`, {
        parent: parent.path,
        kind,
      })
    ).objects as ObjectSummary[],
  objectProperties: (ref: ObjectRef) =>
    call<ObjectProperties>('POST', `${dbPrefix(ref)}/objects/properties`, { ref: ref.path }),
  /** What a routine, a type or a table is, described by the server itself. */
  objectFacts: (ref: ObjectRef) =>
    call<{ kind: string; properties: PropertySpec[]; values: Record<string, Cell> }>(
      'POST',
      `${dbPrefix(ref)}/objects/facts`,
      { ref: ref.path },
    ),
  /** A statement about an object, written by the server and not run: the text of its first statement. */
  objectStatement: async (
    ref: ObjectRef,
    action: 'invoke' | 'refresh' | 'select',
    values?: readonly ({ value: string | null } | { default: true })[],
  ): Promise<string> =>
    (
      await call<EngineStatements>('POST', `${dbPrefix(ref)}/objects/statement`, {
        ref: ref.path,
        action,
        ...(values !== undefined ? { values } : {}),
      })
    ).statements
      .map((q) => q.text)
      .join('\n'),
  /** The parts of a definition the engine keeps as text; null when it stays text. */
  definitionParts: async (at: ObjectRef, kind: string, property: string, text: string) =>
    (await call<EngineObjectParts>('POST', `${dbPrefix(at)}/objects/parts`, { kind, property, text }))
      .parts ?? null,
  /** The definition the parts of its form make. */
  definitionText: async (
    at: ObjectRef,
    kind: string,
    property: string,
    parts: Record<string, unknown>,
    named?: { name: string; namespace?: string },
  ) =>
    (await call<EngineObjectParts>('POST', `${dbPrefix(at)}/objects/parts`, { kind, property, parts, named }))
      .text ?? '',
  objectDependencies: (ref: ObjectRef) =>
    call<EngineObjectDependencies>('POST', `${dbPrefix(ref)}/objects/dependencies`, { ref: ref.path }),
  /**
   * `via`: the database the statements run in. Creating or dropping a database runs outside it, so
   * the caller names another one (or none: the connection's own).
   */
  objectChange: (
    via: ObjectRef,
    apply: boolean,
    change: {
      ref: ObjectRef
      before: ObjectProperties | null
      after: ObjectProperties | null
      options?: OptionValues
    },
  ) =>
    call<EngineStatements>('POST', `${dbPrefix(via)}/objects/changes${apply ? '' : '/preview'}`, {
      ...change,
      ref: change.ref.path,
    }),

  /** A copy runs on a session of the source's database, a database's on the server's own. */
  copyOptions: async (ref: ObjectRef) => {
    const via = ref.path.length === 1 ? `/servers/${ref.server}` : dbPrefix(ref)
    const r = await call<EngineCopyOptions>('POST', `${via}/objects/copy/options`, { ref: ref.path })
    return { ...r, options: r.options as PropertySpec[] }
  },
  copy: (
    apply: boolean,
    copy: {
      source: ObjectRef
      target: ObjectRef
      content: EngineCopyOptions['contents'][number]
      options?: OptionValues
    },
  ) => {
    const via = copy.source.path.length === 1 ? `/servers/${copy.source.server}` : dbPrefix(copy.source)
    return call<EngineCopyResult>('POST', `${via}/objects/copy${apply ? '' : '/preview'}`, {
      source: copy.source.path,
      target: copy.target.path,
      content: copy.content,
      ...(copy.options !== undefined ? { options: copy.options } : {}),
    })
  },

  /** Every record of a record container, removed (structure.empty); without `apply` the statements only. */
  empty: (apply: boolean, container: ObjectRef) =>
    call<EngineStatements>('POST', `${dbPrefix(container)}/objects/empty${apply ? '' : '/preview'}`, {
      ref: container.path,
    }),

  // the normalization wizard (structure.normalize); `table` is the record container
  normalizeFacts: (table: ObjectRef) =>
    call<EngineNormalizeFacts>('POST', `${dbPrefix(table)}/objects/normalize/facts`, { ref: table.path }),
  normalizeDependencies: (table: ObjectRef) =>
    call<EngineNormalizeDependencies>('POST', `${dbPrefix(table)}/objects/normalize/dependencies`, {
      ref: table.path,
    }),
  normalize: (apply: boolean, table: ObjectRef, step: EngineNormalizeRequest['step']) =>
    call<EngineStatements>('POST', `${dbPrefix(table)}/objects/normalize${apply ? '' : '/preview'}`, {
      ref: table.path,
      step,
    }),

  // export and import
  transferOptions: async (db: ObjectRef) => {
    const r = await call<EngineTransferOptions>('GET', `${dbPrefix(db)}/transfer/options`)
    return {
      ...r,
      dump: r.dump as PropertySpec[] | null,
      import: r.import as PropertySpec[] | null,
      bulk: r.bulk as BulkFormat[] | null,
    }
  },
  exportDump: (
    db: ObjectRef,
    req: { objects: ObjectRef[]; options: OptionValues; compression: EngineCompression; filename?: string },
  ) =>
    call<EngineExportTicket>('POST', `${dbPrefix(db)}/export`, {
      kind: 'dump',
      ...req,
      objects: req.objects.map((o) => o.path),
    }),
  /** The database as the engine's own file (`export.file`). */
  exportFile: (db: ObjectRef, req: { compression: EngineCompression; filename?: string }) =>
    call<EngineExportTicket>('POST', `${dbPrefix(db)}/export`, { kind: 'file', ...req }),
  exportBulk: (
    db: ObjectRef,
    req: {
      source: { container: ObjectRef; fields?: string[] } | { query: Statement }
      format: string
      options?: OptionValues
      compression: EngineCompression
      filename?: string
    },
  ) =>
    call<EngineExportTicket>('POST', `${dbPrefix(db)}/export`, {
      kind: 'bulk',
      ...req,
      source:
        'container' in req.source ? { ...req.source, container: req.source.container.path } : req.source,
    }),
  downloadUrl: (server: number, id: string) => `/api/servers/${server}/transfer/download/${enc(id)}`,
  downloadText: (
    server: number,
    id: string,
    opts: { signal?: AbortSignal; onProgress?: (bytes: number) => void } = {},
  ) => callText(`/servers/${server}/transfer/download/${enc(id)}`, opts),
  importScript: (
    db: ObjectRef,
    body: Blob | string,
    q: { onError: 'stop' | 'continue'; options?: OptionValues },
    onEvent: (e: EngineImportEvent) => void,
    signal?: AbortSignal,
  ) =>
    callBody<null>(
      `${dbPrefix(db)}/import${qs({
        onError: q.onError,
        options: q.options !== undefined ? JSON.stringify(q.options) : undefined,
      })}`,
      body,
      { onLine: (v) => onEvent(v as EngineImportEvent), ...(signal !== undefined ? { signal } : {}) },
    ),
  importBulk: (
    container: ObjectRef,
    body: Blob | string,
    /** `fields`: per column of the file its field, null for one left out. `onConflict: 'skip'`: records already there are passed over. */
    q: { format: string; fields?: (string | null)[]; onConflict?: 'skip'; options?: OptionValues },
    signal?: AbortSignal,
  ) =>
    callBody<EngineBulkImportResponse>(
      `${containerPath(container)}/import${qs({
        format: q.format,
        fields: q.fields !== undefined ? JSON.stringify(q.fields) : undefined,
        onConflict: q.onConflict,
        options: q.options !== undefined ? JSON.stringify(q.options) : undefined,
      })}`,
      body,
      signal !== undefined ? { signal } : {},
    ),
}

/** Query keys of the administration pages: below the server's, so a logout drops them. */
export const adminKey = (server: number, ...rest: unknown[]) =>
  ['srv', server, 'engine', 'admin', ...rest] as const

/** The statements of a preview as one text. */
export const statementsText = (s: EngineStatements): string =>
  s.statements.map((q) => (/;\s*$/.test(q.text) ? q.text : `${q.text};`)).join('\n')
