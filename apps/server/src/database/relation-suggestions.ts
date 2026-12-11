import { createHash } from 'node:crypto'
import type {
  RelationRef,
  RelationSuggestion,
  RelationSuggestionsResponse,
  RelationSuggestionsSaveResponse,
  SuggestionNotice,
} from '@bettermyadmin/contracts'
import type { Conn } from '@bettermyadmin/engine-mysql'
import {
  type Candidate,
  type DataCheck,
  type GRelation,
  type GSchema,
  type QuerySample,
  type Suggestion,
  candidateId,
  findCandidates,
  scoreSuggestions,
} from '@bettermyadmin/graph-export'
import { getForeignersInternal, updateInternalRelations } from '@bettermyadmin/metadata'
import { backquote, quoteString } from '@bettermyadmin/sql-gen'
import type { Context } from 'hono'
import { registerBackground } from '../db/background.ts'
import { runOutsideRequestScope } from '../db/request-scope.ts'
import { MysqlError } from '../http/errors.ts'
import { localStore } from '../metadata/service.ts'
import type { ServerEnv } from '../routes/server.ts'
import { type DbCtx, withDb } from './context.ts'
import { loadGraphSchema } from './knowledge-graph.ts'

/**
 * Suggested relations (BetterMyAdmin-only, X66): relations that are not declared as foreign keys,
 * found by the fixed rules of packages/graph-export/src/infer from the joins of recorded
 * statements, the names and types of the columns and a bounded check of the values.
 *
 * The result is kept per (server, user, database): the pages read it at once and never wait for
 * the inference. It is computed on the user's own connection, so it holds only what that account
 * can see: on "Check now", and in the background when the database is opened and the result is
 * older than SuggestRelationsInterval. One refresh per database at a time; a logout stops it.
 * Nothing is written to the database; saving a suggestion writes pma__relation like the Relation
 * view does.
 */

/** distinct non-NULL child values a value check looks at */
export const SAMPLE_VALUES = 5000
/** the longest one value check may run */
export const CHECK_MS = 3000
/** value checks of one refresh; the candidates after that stay unchecked */
export const MAX_CHECKS = 400
/** the longest the value checks of one refresh may take together */
export const REFRESH_MS = 120_000
/** statement digests read, the most executed first */
export const DIGEST_ROWS = 5000
/** statements of the SQL history and bookmarks read */
const HISTORY_ROWS = 2000

interface Stored {
  version: 1
  fingerprint: string
  statements: number
  notices: SuggestionNotice[]
  suggestions: RelationSuggestion[]
}

interface Entry {
  computedAt: number | null
  data: Stored | null
  rejected: string[]
}

// ------------------------------------------------------------------ the store

/** without a DataDir the results live as long as the process */
const memory = new Map<string, { computedAt: number | null; data: string | null; rejected: string[] }>()
const storeKey = (server: number, user: string, db: string) => `${server}\u0000${user}\u0000${db}`

function readEntry(ctx: DbCtx): Entry {
  const local = localStore(ctx.c.get('deps').cfg)
  const raw =
    local !== null
      ? local.suggestions(ctx.serverIndex, ctx.user, ctx.db)
      : (memory.get(storeKey(ctx.serverIndex, ctx.user, ctx.db)) ?? null)
  if (raw === null) return { computedAt: null, data: null, rejected: [] }
  let data: Stored | null = null
  try {
    const v = raw.data === null ? null : (JSON.parse(raw.data) as Stored)
    if (v !== null && v.version === 1 && Array.isArray(v.suggestions)) data = v
  } catch {
    // an unreadable result is no result
  }
  return { computedAt: data === null ? null : raw.computedAt, data, rejected: raw.rejected }
}

function writeResult(ctx: DbCtx, computedAt: number, data: Stored): void {
  const local = localStore(ctx.c.get('deps').cfg)
  const text = JSON.stringify(data)
  if (local !== null) {
    local.putSuggestions(ctx.serverIndex, ctx.user, ctx.db, computedAt, text)
    return
  }
  const k = storeKey(ctx.serverIndex, ctx.user, ctx.db)
  memory.set(k, { computedAt, data: text, rejected: memory.get(k)?.rejected ?? [] })
}

function writeRejected(ctx: DbCtx, rejected: string[]): void {
  const local = localStore(ctx.c.get('deps').cfg)
  if (local !== null) {
    local.putRejectedSuggestions(ctx.serverIndex, ctx.user, ctx.db, rejected)
    return
  }
  const k = storeKey(ctx.serverIndex, ctx.user, ctx.db)
  const have = memory.get(k)
  memory.set(k, { computedAt: have?.computedAt ?? null, data: have?.data ?? null, rejected })
}

/** Forgets the in-memory results (tests). */
export function clearSuggestionMemory(): void {
  memory.clear()
}

// ------------------------------------------------------------------ pure helpers (unit-tested)

/** What the suggestions depend on in the schema: tables, columns, keys and relations. */
export function schemaFingerprint(schema: GSchema): string {
  const h = createHash('sha1')
  for (const t of schema.tables) {
    h.update(
      JSON.stringify([
        t.name,
        t.view,
        t.columns.map((c) => [c.name, c.type]),
        t.primaryKey,
        [...t.uniqueKeys].map((k) => k.join('\u0000')).sort(),
      ]),
    )
  }
  for (const r of [...schema.relations].sort((a, b) =>
    `${a.table}\u0000${a.columns}` < `${b.table}\u0000${b.columns}` ? -1 : 1,
  ))
    h.update(JSON.stringify([r.kind, r.table, r.columns, r.refTable, r.refColumns]))
  return h.digest('hex')
}

/**
 * The stored suggestions that still hold in the schema as it is now: both tables and all columns
 * exist, the child columns have no relation yet, and the user did not reject them.
 */
export function currentSuggestions(
  stored: readonly RelationSuggestion[],
  schema: GSchema,
  rejected: readonly string[],
): RelationSuggestion[] {
  const byName = new Map(schema.tables.map((t) => [t.name, new Set(t.columns.map((c) => c.name))]))
  const taken = new Set(
    schema.relations.map((r) => `${r.table}\u0000${[...r.columns].sort().join('\u0000')}`),
  )
  const no = new Set(rejected)
  return stored.filter((s) => {
    if (no.has(s.id)) return false
    const child = byName.get(s.table)
    const parent = byName.get(s.refTable)
    if (child === undefined || parent === undefined) return false
    if (!s.columns.every((c) => child.has(c)) || !s.refColumns.every((c) => parent.has(c))) return false
    return !taken.has(`${s.table}\u0000${[...s.columns].sort().join('\u0000')}`)
  })
}

/** Whether the result is due for a refresh: never computed, the schema changed, or too old. */
export function isStale(
  entry: { computedAt: number | null; fingerprint: string | null },
  fingerprint: string,
  intervalSeconds: number,
  now: number,
): boolean {
  if (entry.computedAt === null || entry.fingerprint !== fingerprint) return true
  return intervalSeconds > 0 && now - entry.computedAt > intervalSeconds * 1000
}

/** The statement of the value check of a candidate (one row: values looked at, values without a parent). */
export function dataCheckSql(db: string, c: RelationRef, mariaDb: boolean): string {
  const child = `${backquote(db)}.${backquote(c.table)}`
  const parent = `${backquote(db)}.${backquote(c.refTable)}`
  const cols = c.columns.map((x) => backquote(x))
  const on = c.columns.map((x, i) => `p.${backquote(c.refColumns[i] ?? '')} = s.${backquote(x)}`)
  const first = `p.${backquote(c.refColumns[0] ?? '')}`
  const body = `COUNT(*) AS \`n\`, COALESCE(SUM(${first} IS NULL), 0) AS \`orphans\` FROM (SELECT DISTINCT ${cols.join(', ')} FROM ${child} WHERE ${cols.map((x) => `${x} IS NOT NULL`).join(' AND ')} LIMIT ${SAMPLE_VALUES}) s LEFT JOIN ${parent} p ON ${on.join(' AND ')}`
  return mariaDb
    ? `SET STATEMENT max_statement_time=${CHECK_MS / 1000} FOR SELECT ${body}`
    : `SELECT /*+ MAX_EXECUTION_TIME(${CHECK_MS}) */ ${body}`
}

/** The marker of the knowledge graph's own joins of inferred relations: they are no evidence. */
export const OWN_JOIN = /\?\s+IS\s+NOT\s+NULL/i

const FK_ENGINES = new Set(['innodb', 'ndbcluster', 'ndb', 'pbxt'])

interface TableFacts {
  engine: string
  partitioned: boolean
  /** column → collation ('' for the types without one) */
  collations: Map<string, string>
}

/** Why a FOREIGN KEY cannot be offered for a suggestion, or null. */
export function fkBlocked(
  s: Suggestion,
  facts: ReadonlyMap<string, TableFacts>,
): RelationSuggestion['fkBlocked'] {
  const child = facts.get(s.table)
  const parent = facts.get(s.refTable)
  if (child === undefined || parent === undefined) return 'engine'
  if (
    !FK_ENGINES.has(child.engine.toLowerCase()) ||
    child.engine.toLowerCase() !== parent.engine.toLowerCase()
  )
    return 'engine'
  if (child.partitioned || parent.partitioned) return 'partitioned'
  if (!s.exactTypes) return 'types'
  for (let i = 0; i < s.columns.length; i++) {
    if (
      (child.collations.get(s.columns[i] ?? '') ?? '') !==
      (parent.collations.get(s.refColumns[i] ?? '') ?? '')
    )
      return 'types'
  }
  if (s.data === null || s.data.limited) return 'unchecked'
  return s.data.matched === s.data.sampled ? null : 'orphans'
}

// ------------------------------------------------------------------ the evidence

const DENIED = new Set([1142, 1044, 1045, 1227, 1143, 1146, 1049])
const TIMED_OUT = new Set([3024, 1969, 1317])

/** The statements recorded for this database: digests, and the user's SQL history and bookmarks. */
async function readSamples(ctx: DbCtx, notices: Set<SuggestionNotice>): Promise<QuerySample[]> {
  const out: QuerySample[] = []
  const q = (s: string) => quoteString(s)
  const like = `%${ctx.db.replace(/[\\%_]/g, '\\$&')}%`
  try {
    const on = await ctx.conn.rows('SELECT @@performance_schema AS `v`', 'suggestRelations.digests')
    if ((on[0]?.v ?? '0') !== '1') notices.add('performance-schema-off')
    else {
      const rows = await ctx.conn.rows(
        `SELECT \`SCHEMA_NAME\`, \`DIGEST_TEXT\`, \`COUNT_STAR\` FROM \`performance_schema\`.\`events_statements_summary_by_digest\` WHERE \`DIGEST_TEXT\` IS NOT NULL AND (\`SCHEMA_NAME\` = ${q(ctx.db)} OR \`DIGEST_TEXT\` LIKE ${q(like)}) AND (\`DIGEST_TEXT\` LIKE '%JOIN%' OR \`DIGEST_TEXT\` LIKE '%WHERE%') ORDER BY \`COUNT_STAR\` DESC LIMIT ${DIGEST_ROWS}`,
        'suggestRelations.digests',
      )
      for (const r of rows) {
        const text = r.DIGEST_TEXT ?? ''
        if (text === '' || OWN_JOIN.test(text)) continue
        out.push({ text, schema: r.SCHEMA_NAME ?? null, count: Number(r.COUNT_STAR ?? '1') || 1 })
      }
    }
  } catch (e) {
    if (!(e instanceof MysqlError)) throw e
    notices.add(DENIED.has(e.extra.errno ?? 0) ? 'performance-schema-denied' : 'performance-schema-off')
  }
  // the user's own statements in the configuration storage
  if (ctx.control !== null) {
    const h = ctx.rp.sqlHistoryFeature
    if (h !== null) {
      const r = await ctx.control.tryQuery(
        `SELECT \`sqlquery\`, COUNT(*) AS \`n\` FROM ${backquote(h.database)}.${backquote(h.history)} WHERE \`username\` = ${q(ctx.user)} AND \`db\` = ${q(ctx.db)} GROUP BY \`sqlquery\` LIMIT ${HISTORY_ROWS}`,
      )
      if (r !== false)
        for (const row of r.rows)
          out.push({ text: row.sqlquery ?? '', schema: ctx.db, count: Number(row.n ?? '1') || 1 })
    }
    const b = ctx.rp.bookmarkFeature
    if (b !== null) {
      const r = await ctx.control.tryQuery(
        `SELECT \`query\` FROM ${backquote(b.database)}.${backquote(b.bookmark)} WHERE \`dbase\` = ${q(ctx.db)} AND (\`user\` = ${q(ctx.user)} OR \`user\` = '') LIMIT ${HISTORY_ROWS}`,
      )
      if (r !== false) for (const row of r.rows) out.push({ text: row.query ?? '', schema: ctx.db, count: 1 })
    }
  }
  return out
}

async function checkValues(conn: Conn, db: string, c: Candidate): Promise<DataCheck | null> {
  try {
    const rows = await conn.rows(
      dataCheckSql(db, c, conn.serverInfo?.isMariaDb ?? false),
      'suggestRelations.check',
    )
    const n = Number(rows[0]?.n ?? '0')
    const orphans = Number(rows[0]?.orphans ?? '0')
    return { sampled: n, matched: n - orphans, limited: n >= SAMPLE_VALUES }
  } catch (e) {
    if (e instanceof MysqlError) return null
    throw e
  }
}

async function tableFacts(ctx: DbCtx): Promise<Map<string, TableFacts>> {
  const collate = await ctx.dbi.collateForIS()
  const where = `\`TABLE_SCHEMA\` ${collate} = ${ctx.dbi.quoteString(ctx.db)}`
  const out = new Map<string, TableFacts>()
  for (const r of await ctx.conn.rows(
    `SELECT \`TABLE_NAME\`, \`ENGINE\`, \`CREATE_OPTIONS\` FROM \`information_schema\`.\`TABLES\` WHERE ${where}`,
    'suggestRelations.tables',
  ))
    out.set(r.TABLE_NAME ?? '', {
      engine: r.ENGINE ?? '',
      partitioned: /partitioned/i.test(r.CREATE_OPTIONS ?? ''),
      collations: new Map(),
    })
  for (const r of await ctx.conn.rows(
    `SELECT \`TABLE_NAME\`, \`COLUMN_NAME\`, \`COLLATION_NAME\` FROM \`information_schema\`.\`COLUMNS\` WHERE ${where} AND \`COLLATION_NAME\` IS NOT NULL`,
    'suggestRelations.tables',
  ))
    out.get(r.TABLE_NAME ?? '')?.collations.set(r.COLUMN_NAME ?? '', r.COLLATION_NAME ?? '')
  return out
}

/** Reads the evidence and computes the suggestions of the whole database, as this user sees it. */
export async function computeSuggestions(ctx: DbCtx, signal?: AbortSignal): Promise<Stored> {
  const { schema } = await loadGraphSchema(ctx)
  const notices = new Set<SuggestionNotice>()
  const samples = await readSamples(ctx, notices)
  const candidates = findCandidates(schema, samples)
  const checks = new Map<string, DataCheck | null>()
  const started = Date.now()
  // the candidates the statements join on first: they are the likeliest to be real
  const order = [...candidates].sort((a, b) => (b.join?.executions ?? -1) - (a.join?.executions ?? -1))
  let done = 0
  for (const c of order) {
    if (signal?.aborted) throw new RefreshAborted()
    if (done >= MAX_CHECKS || Date.now() - started > REFRESH_MS) {
      notices.add('checks-incomplete')
      break
    }
    checks.set(c.id, await checkValues(ctx.conn, ctx.db, c))
    done++
    // one check at a time, and the event loop between them: requests come first
    await new Promise((r) => setImmediate(r))
  }
  if (signal?.aborted) throw new RefreshAborted()
  const facts = await tableFacts(ctx)
  const suggestions = scoreSuggestions(candidates, checks).map(
    (s): RelationSuggestion => ({
      id: s.id,
      table: s.table,
      columns: s.columns,
      refTable: s.refTable,
      refColumns: s.refColumns,
      confidence: s.confidence,
      ambiguous: s.ambiguous,
      selected: s.selected,
      join: s.join,
      name: s.name,
      typeNotes: s.typeNotes,
      data: s.data,
      fkBlocked: fkBlocked(s, facts),
    }),
  )
  return {
    version: 1,
    fingerprint: schemaFingerprint(schema),
    statements: samples.length,
    notices: [...notices].sort(),
    suggestions,
  }
}

export class RefreshAborted extends Error {}

// ------------------------------------------------------------------ refresh: one per database at a time

const running = new Map<string, Promise<void>>()
const runKey = (c: Context<ServerEnv>, db: string) => storeKey(c.get('serverIndex'), c.get('creds').user, db)

/** How many refreshes are running (tests). */
export const runningRefreshes = () => running.size

/**
 * Starts the refresh of a database on a connection of its own, outside the request, unless one is
 * already running; the promise settles when it is done (it never rejects: a failed refresh leaves
 * the stored result as it was).
 */
export function refreshSuggestions(c: Context<ServerEnv>, db: string): Promise<void> {
  const key = runKey(c, db)
  const have = running.get(key)
  if (have !== undefined) return have
  const abort = new AbortController()
  const unregister = registerBackground(c.get('session').id, c.get('serverIndex'), abort)
  const job = runOutsideRequestScope(() =>
    withDb(
      c,
      async (ctx) => {
        const data = await computeSuggestions(ctx, abort.signal)
        if (!abort.signal.aborted) writeResult(ctx, Date.now(), data)
      },
      { db },
    ),
  )
    .catch(() => undefined)
    .finally(() => {
      unregister()
      running.delete(key)
    })
  running.set(key, job)
  return job
}

// ------------------------------------------------------------------ what the pages read

async function state(
  ctx: DbCtx,
  opts: { table?: string | undefined; auto: boolean },
): Promise<RelationSuggestionsResponse> {
  const { schema } = await loadGraphSchema(ctx)
  const entry = readEntry(ctx)
  const fingerprint = schemaFingerprint(schema)
  const interval = ctx.cfg.SuggestRelationsInterval
  const stale = isStale(
    { computedAt: entry.computedAt, fingerprint: entry.data?.fingerprint ?? null },
    fingerprint,
    interval,
    Date.now(),
  )
  // opening the database refreshes an old result in the background: the answer does not wait
  if (opts.auto && stale && interval > 0) void refreshSuggestions(ctx.c, ctx.db)
  let suggestions = currentSuggestions(entry.data?.suggestions ?? [], schema, entry.rejected)
  if (opts.table !== undefined) suggestions = suggestions.filter((s) => s.table === opts.table)
  return {
    db: ctx.db,
    computedAt: entry.computedAt,
    stale,
    refreshing: running.has(runKey(ctx.c, ctx.db)),
    storage: ctx.control !== null && ctx.rp.relationFeature !== null,
    autoApply: ctx.cfg.KnowledgeGraphAutoRelations,
    statements: entry.data?.statements ?? 0,
    notices: entry.data?.notices ?? [],
    suggestions,
  }
}

/** GET …/:db/relation-suggestions */
export const suggestionsState = (ctx: DbCtx, table?: string) => state(ctx, { table, auto: true })

/**
 * Opening a database (the page calls GET …/relation-suggestions/touch): starts the background
 * refresh when the stored result is older than SuggestRelationsInterval, and says whether it did.
 * Reads the local store only, so nothing waits.
 */
export function touchSuggestions(ctx: DbCtx): boolean {
  const interval = ctx.cfg.SuggestRelationsInterval
  if (interval <= 0) return false
  const entry = readEntry(ctx)
  if (entry.computedAt !== null && Date.now() - entry.computedAt <= interval * 1000) return false
  void refreshSuggestions(ctx.c, ctx.db)
  return true
}

/** POST …/:db/relation-suggestions/refresh ("Check now"): waits for the refresh, then the state. */
export async function suggestionsRefresh(ctx: DbCtx, table?: string): Promise<RelationSuggestionsResponse> {
  await refreshSuggestions(ctx.c, ctx.db)
  return state(ctx, { table, auto: false })
}

/** POST …/:db/relation-suggestions/reject: the user's "not a relation" list. */
export async function suggestionsReject(
  ctx: DbCtx,
  ids: string[],
  rejected: boolean,
  table?: string,
): Promise<RelationSuggestionsResponse> {
  const have = new Set(readEntry(ctx).rejected)
  for (const id of ids) {
    if (rejected) have.add(id)
    else have.delete(id)
  }
  writeRejected(ctx, [...have].sort())
  return state(ctx, { table, auto: false })
}

/** The relations of a request that the schema can hold: known tables and columns, pairwise. */
export function validRelations(schema: GSchema, relations: readonly RelationRef[]): RelationRef[] {
  const byName = new Map(schema.tables.map((t) => [t.name, new Set(t.columns.map((c) => c.name))]))
  const seen = new Set<string>()
  return relations.filter((r) => {
    const child = byName.get(r.table)
    const parent = byName.get(r.refTable)
    if (child === undefined || parent === undefined || r.columns.length !== r.refColumns.length) return false
    if (!r.columns.every((c) => child.has(c)) || !r.refColumns.every((c) => parent.has(c))) return false
    const id = candidateId(r.table, r.columns, r.refTable, r.refColumns)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

/**
 * POST …/:db/relation-suggestions/save: writes the relations of one column to pma__relation, the
 * way the Relation view's internal relationships do (Table::updateInternalRelations). A relation
 * of several columns cannot be stored there.
 */
export async function suggestionsSave(
  ctx: DbCtx,
  relations: readonly RelationRef[],
  table?: string,
): Promise<RelationSuggestionsSaveResponse> {
  const { schema } = await loadGraphSchema(ctx)
  const taken = new Set(
    schema.relations.map((r) => `${r.table}\u0000${[...r.columns].sort().join('\u0000')}`),
  )
  const valid = validRelations(schema, relations).filter(
    (r) => !taken.has(`${r.table}\u0000${[...r.columns].sort().join('\u0000')}`),
  )
  const notSaved: RelationRef[] = []
  let saved = 0
  const can = ctx.control !== null && ctx.rp.relationFeature !== null
  const byTable = new Map<string, RelationRef[]>()
  for (const r of valid) {
    if (!can || r.columns.length !== 1) notSaved.push(r)
    else byTable.set(r.table, [...(byTable.get(r.table) ?? []), r])
  }
  if (ctx.control !== null) {
    for (const [t, rels] of byTable) {
      const existing = await getForeignersInternal(ctx.control, ctx.rp, ctx.db, t)
      const rows = rels
        .filter((r) => existing[r.columns[0] ?? ''] === undefined)
        .map((r) => ({
          masterField: r.columns[0] ?? '',
          foreignDb: ctx.db,
          foreignTable: r.refTable,
          foreignField: r.refColumns[0] ?? '',
        }))
      if (rows.length === 0) continue
      await updateInternalRelations(ctx.control, ctx.rp, ctx.db, t, rows, existing)
      saved += rows.length
    }
  }
  return { ...(await state(ctx, { table, auto: false })), saved, notSaved }
}

/**
 * The relations an export adds to the declared ones: the suggestions the request names, and with
 * KnowledgeGraphAutoRelations the stored high-confidence ones. Columns that already have a
 * relation are left alone.
 */
export function inferredRelations(
  ctx: DbCtx,
  schema: GSchema,
  requested: readonly RelationRef[],
): GRelation[] {
  const wanted = [...requested]
  if (ctx.cfg.KnowledgeGraphAutoRelations) {
    const entry = readEntry(ctx)
    for (const s of currentSuggestions(entry.data?.suggestions ?? [], schema, entry.rejected))
      if (s.confidence === 'high' && s.selected) wanted.push(s)
  }
  const taken = new Set(
    schema.relations.map((r) => `${r.table}\u0000${[...r.columns].sort().join('\u0000')}`),
  )
  const names = new Set(schema.relations.map((r) => `${r.table}\u0000${r.name}`))
  const out: GRelation[] = []
  for (const r of validRelations(schema, wanted)) {
    const k = `${r.table}\u0000${[...r.columns].sort().join('\u0000')}`
    if (taken.has(k)) continue
    taken.add(k)
    let name = `${r.table}_${r.columns.join('_')}`
    while (names.has(`${r.table}\u0000${name}`)) name += '_'
    names.add(`${r.table}\u0000${name}`)
    out.push({
      kind: 'inferred',
      name,
      table: r.table,
      columns: [...r.columns],
      refTable: r.refTable,
      refColumns: [...r.refColumns],
    })
  }
  return out
}
