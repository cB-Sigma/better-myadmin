/**
 * Query plans (`engine.feature('explain')`): EXPLAIN in JSON, with the options each version has,
 * read into a tree. With ANALYZE the statement really runs; it runs inside a transaction that is
 * rolled back (a savepoint when the session is already in one), so a plan of an INSERT, UPDATE,
 * DELETE or MERGE leaves the data as it was.
 */
import type { Cell, NativeQuery, PropertySpec } from '@bettermyadmin/engine-api'
import type { ExplainPort, Session } from '@bettermyadmin/engine-api/server'
import { split } from '@bettermyadmin/pg-sql'
import { PG_SQL } from '../../descriptor/index.ts'
import { PgEngineError, textParams } from '../errors.ts'
import { flag, readOptions } from '../options.ts'
import { type PgSession, pg } from '../session.ts'
import { rethrowNeutral } from './run.ts'

const V16 = 160000
const V17 = 170000

export interface ExplainOptions {
  /** Run the statement and report what happened. */
  analyze: boolean
  verbose?: boolean
  costs?: boolean
  /** Configuration parameters that differ from their defaults and affect planning. */
  settings?: boolean
  buffers?: boolean
  /** WAL written; with `analyze`. */
  wal?: boolean
  /** Per-node times; with `analyze` (on by default there). */
  timing?: boolean
  summary?: boolean
  /** A plan for `$1` placeholders without values; not with `analyze`. From PostgreSQL 16. */
  genericPlan?: boolean
  /** Memory the planner used. From PostgreSQL 17. */
  memory?: boolean
  /** The cost of converting the result for the client; with `analyze`. From PostgreSQL 17. */
  serialize?: 'none' | 'text' | 'binary'
}

export interface PgPlanNode {
  /** 'Seq Scan', 'Hash Join', … */
  type: string
  /** How the node feeds its parent: 'Outer', 'Inner', 'Member', 'InitPlan', 'SubPlan', 'Subquery'. */
  parentRelationship: string | null
  subplan: string | null
  schema: string | null
  relation: string | null
  alias: string | null
  index: string | null
  joinType: string | null
  strategy: string | null
  cost: { startup: number; total: number } | null
  /** The planner's estimate. */
  rows: number | null
  width: number | null
  /** With ANALYZE: per loop, as the server reports; `loops` 0 is a node that never ran. */
  actual: { startupMs: number | null; totalMs: number | null; rows: number; loops: number } | null
  /** Time spent in the node itself, over all loops, without its children; null without timing. */
  exclusiveMs: number | null
  /** Conditions and filters, by the server's label ('Filter', 'Index Cond', 'Hash Cond', …). */
  conditions: Record<string, string>
  /** Everything else the server printed for the node, by its label. */
  details: Record<string, unknown>
  children: PgPlanNode[]
}

export interface PgPlan {
  root: PgPlanNode
  planningMs: number | null
  executionMs: number | null
  triggers: { name: string; relation: string | null; timeMs: number | null; calls: number | null }[]
  /** The parameters `settings` reported. */
  settings: Record<string, string>
  /** What the server printed beside the plan (JIT, Planning buffers, Serialization, Query Identifier, …). */
  details: Record<string, unknown>
  /** The statement that was sent. */
  statement: string
  /** The server's JSON as it was. */
  raw: unknown
}

/** The typed options, or the neutral form of them: values of `options()` by name. */
export type ExplainInput = ExplainOptions & { options?: Readonly<Record<string, Cell>> }

export interface PgExplainPort extends Required<ExplainPort> {
  explain(s: Session, q: NativeQuery, opts: ExplainInput): Promise<{ format: 'tree'; plan: PgPlan }>
  /** The EXPLAIN statement for a query, without running it. */
  statement(s: Session, q: NativeQuery, opts: ExplainInput): NativeQuery
}

/** The switches of EXPLAIN on a server version, as form fields. */
export function explainOptionSpecs(versionNum: number): PropertySpec[] {
  return [
    flag('verbose', 'VERBOSE'),
    flag('costs', 'COSTS', { default: 'true' }),
    flag('settings', 'SETTINGS'),
    flag('buffers', 'BUFFERS'),
    flag('wal', 'WAL', { help: 'With ANALYZE.' }),
    flag('timing', 'TIMING', { help: 'With ANALYZE.' }),
    flag('summary', 'SUMMARY'),
    ...(versionNum >= V16 ? [flag('genericPlan', 'GENERIC_PLAN', { help: 'Not with ANALYZE.' })] : []),
    ...(versionNum >= V17
      ? [
          flag('memory', 'MEMORY'),
          {
            name: 'serialize',
            label: 'SERIALIZE',
            type: 'select',
            options: ['none', 'text', 'binary'].map((value) => ({ value, label: value.toUpperCase() })),
            help: 'With ANALYZE.',
          } as PropertySpec,
        ]
      : []),
  ]
}

function typed(o: ExplainInput, versionNum: number): ExplainOptions {
  const { options, ...rest } = o
  return { ...rest, ...readOptions(explainOptionSpecs(versionNum), options) } as ExplainOptions
}

const onOff = (name: string, v: boolean | undefined): string[] =>
  v === undefined ? [] : [`${name} ${v ? 'TRUE' : 'FALSE'}`]

/** The option list of EXPLAIN; refuses combinations the server would refuse. */
export function explainOptions(o: ExplainOptions, versionNum: number): string[] {
  const out = ['FORMAT JSON']
  if (o.analyze) out.push('ANALYZE TRUE')
  out.push(...onOff('VERBOSE', o.verbose), ...onOff('COSTS', o.costs), ...onOff('SETTINGS', o.settings))
  out.push(...onOff('BUFFERS', o.buffers))
  if (o.wal !== undefined) {
    if (o.wal && !o.analyze) throw new RangeError('WAL needs ANALYZE')
    out.push(...onOff('WAL', o.wal))
  }
  if (o.timing !== undefined) {
    if (o.timing && !o.analyze) throw new RangeError('TIMING needs ANALYZE')
    out.push(...onOff('TIMING', o.timing))
  }
  out.push(...onOff('SUMMARY', o.summary))
  if (o.genericPlan !== undefined) {
    if (versionNum < V16) throw new RangeError('GENERIC_PLAN needs PostgreSQL 16')
    if (o.genericPlan && o.analyze) throw new RangeError('GENERIC_PLAN cannot be combined with ANALYZE')
    out.push(...onOff('GENERIC_PLAN', o.genericPlan))
  }
  if (o.memory !== undefined) {
    if (versionNum < V17) throw new RangeError('MEMORY needs PostgreSQL 17')
    out.push(...onOff('MEMORY', o.memory))
  }
  if (o.serialize !== undefined) {
    if (versionNum < V17) throw new RangeError('SERIALIZE needs PostgreSQL 17')
    if (o.serialize !== 'none' && !o.analyze) throw new RangeError('SERIALIZE needs ANALYZE')
    out.push(`SERIALIZE ${o.serialize.toUpperCase()}`)
  }
  return out
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

const NODE_KEYS = new Set([
  'Node Type',
  'Parent Relationship',
  'Subplan Name',
  'Schema',
  'Relation Name',
  'Alias',
  'Index Name',
  'Join Type',
  'Strategy',
  'Startup Cost',
  'Total Cost',
  'Plan Rows',
  'Plan Width',
  'Actual Startup Time',
  'Actual Total Time',
  'Actual Rows',
  'Actual Loops',
  'Plans',
])

export function planNode(raw: unknown): PgPlanNode {
  const n = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const children = Array.isArray(n.Plans) ? n.Plans.map(planNode) : []
  const conditions: Record<string, string> = {}
  const details: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(n)) {
    if (NODE_KEYS.has(key)) continue
    if (typeof value === 'string' && (/ Cond$/.test(key) || /Filter$/.test(key))) conditions[key] = value
    else details[key] = value
  }
  const loops = num(n['Actual Loops'])
  const total = num(n['Actual Total Time'])
  const actual =
    loops === null
      ? null
      : {
          startupMs: num(n['Actual Startup Time']),
          totalMs: total,
          rows: num(n['Actual Rows']) ?? 0,
          loops,
        }
  let exclusiveMs: number | null = null
  if (actual !== null && total !== null) {
    // an InitPlan's time is not part of its parent's
    const below = children
      .filter((c) => c.parentRelationship !== 'InitPlan')
      .reduce((sum, c) => sum + (c.actual?.totalMs ?? 0) * (c.actual?.loops ?? 0), 0)
    exclusiveMs = Math.max(0, total * actual.loops - below)
  }
  const startup = num(n['Startup Cost'])
  const totalCost = num(n['Total Cost'])
  return {
    type: str(n['Node Type']) ?? '',
    parentRelationship: str(n['Parent Relationship']),
    subplan: str(n['Subplan Name']),
    schema: str(n.Schema),
    relation: str(n['Relation Name']),
    alias: str(n.Alias),
    index: str(n['Index Name']),
    joinType: str(n['Join Type']),
    strategy: str(n.Strategy),
    cost: startup !== null && totalCost !== null ? { startup, total: totalCost } : null,
    rows: num(n['Plan Rows']),
    width: num(n['Plan Width']),
    actual,
    exclusiveMs,
    conditions,
    details,
    children,
  }
}

/** The JSON of `EXPLAIN (FORMAT JSON)` (an array with one object) as a plan. */
export function readPlan(json: unknown, statement: string): PgPlan {
  const top = (Array.isArray(json) ? json[0] : json) as Record<string, unknown> | undefined
  if (top === undefined || top === null || typeof top !== 'object' || !('Plan' in top)) {
    throw new PgEngineError('other', 'The server returned no plan')
  }
  const { Plan, Triggers, Settings, ...rest } = top
  const details: Record<string, unknown> = { ...rest }
  delete details['Planning Time']
  delete details['Execution Time']
  const settings: Record<string, string> = {}
  if (Settings !== null && typeof Settings === 'object') {
    for (const [k, v] of Object.entries(Settings as Record<string, unknown>)) settings[k] = String(v)
  }
  return {
    root: planNode(Plan),
    planningMs: num(top['Planning Time']),
    executionMs: num(top['Execution Time']),
    triggers: (Array.isArray(Triggers) ? Triggers : []).map((t: Record<string, unknown>) => ({
      name: str(t['Trigger Name']) ?? str(t['Constraint Name']) ?? '',
      relation: str(t.Relation),
      timeMs: num(t.Time),
      calls: num(t.Calls),
    })),
    settings,
    details,
    statement,
    raw: json,
  }
}

function build(s: PgSession, q: NativeQuery, opts: ExplainOptions): string {
  if (q.language !== PG_SQL)
    throw new PgEngineError('other', `PostgreSQL does not explain "${q.language}" queries`)
  const statements = split(q.text, { standardConformingStrings: s.standardConformingStrings, psql: false })
  if (statements.length !== 1) {
    throw new PgEngineError('other', 'EXPLAIN takes one statement', { statement: q.text })
  }
  try {
    return `EXPLAIN (${explainOptions(opts, s.identity.versionInt).join(', ')}) ${(statements[0] as { text: string }).text}`
  } catch (e) {
    if (e instanceof RangeError) throw new PgEngineError('other', e.message)
    throw e
  }
}

export function createExplainPort(): PgExplainPort {
  return {
    options: (s) => explainOptionSpecs(s.identity.versionInt),
    statement: (s, q, opts) => ({
      language: PG_SQL,
      text: build(pg(s), q, typed(opts, s.identity.versionInt)),
      ...(q.params !== undefined ? { params: q.params } : {}),
    }),

    async explain(session, q, given) {
      const s = pg(session)
      const opts = typed(given, s.identity.versionInt)
      const text = build(s, q, opts)
      const params = textParams(q.params)
      const ask = async (): Promise<PgPlan> => {
        // without values the simple protocol: a generic plan has placeholders and nothing to bind
        const res = await s.q(text, params, 'explain', params.length > 0)
        const cell = res.rows[0]?.[0]
        if (cell == null) throw new PgEngineError('other', 'The server returned no plan')
        return readPlan(JSON.parse(cell), text)
      }
      try {
        if (!opts.analyze) return { format: 'tree', plan: await ask() }
        const tx = s.txStatus
        if (tx === 'E') {
          throw new PgEngineError('other', 'The transaction of this session has failed: roll it back first', {
            sqlState: '25P02',
          })
        }
        // the statement runs for real: whatever it changed is undone
        const [open, undo] =
          tx === 'I'
            ? ['BEGIN', 'ROLLBACK']
            : ['SAVEPOINT bma_explain', 'ROLLBACK TO SAVEPOINT bma_explain; RELEASE SAVEPOINT bma_explain']
        await s.q(open, [], 'explain')
        try {
          return { format: 'tree', plan: await ask() }
        } finally {
          await s.q(undo, [], 'explain').catch(() => {})
        }
      } catch (e) {
        rethrowNeutral(e, text)
      }
    },
  }
}
