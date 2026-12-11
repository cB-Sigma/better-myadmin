import type { EngineExecuteResponse, EngineStatementResult } from '@bettermyadmin/contracts'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import { engineApi } from '../../lib/engine/api.ts'

/**
 * Catalog questions the neutral API has no route for yet, asked in the server's own language
 * through `execute` (docs/architecture/18-multi-engine.md#the-postgresql-pages-second-slice).
 * This is the one module of the pages that writes PostgreSQL: every query here is ours, reads
 * `pg_catalog` only, and uses nothing that PostgreSQL 15 lacks. A page uses it only for a server
 * whose query language is `sql:postgresql` (`speaksPostgres`); for any other it shows what the
 * neutral routes give. When the API grows a route for one of these, the query here goes.
 */

export const PG_LANGUAGE = 'sql:postgresql'
export const speaksPostgres = (languageId: string | undefined): boolean => languageId === PG_LANGUAGE

/**
 * A string constant whatever `standard_conforming_strings` is: with a backslash in it the escape
 * form is used, where a backslash is always written doubled.
 */
export function pgText(value: string): string {
  const quoted = value.replaceAll("'", "''")
  return quoted.includes('\\') ? `E'${quoted.replaceAll('\\', '\\\\')}'` : `'${quoted}'`
}

/** An identifier, always quoted. */
export const pgName = (name: string): string => `"${name.replaceAll('"', '""')}"`

/** `"schema"."name"` of a ref's last two segments below the database. */
export function pgQualified(ref: ObjectRef): string {
  return ref.path
    .filter((s) => s.kind !== 'database')
    .map((s) => pgName(s.name))
    .join('.')
}

/** A row by column name; every value is the server's text. */
export type CatalogRow = Readonly<Record<string, string | null>>

/** The rows of one statement of an answer, by column name. Throws the statement's error. */
export function catalogRows(s: EngineStatementResult | undefined): CatalogRow[] {
  if (s === undefined) return []
  if (s.error !== null) throw s.error
  const names = (s.columns ?? []).map((c) => c.name)
  return s.rows.map((row) =>
    Object.fromEntries(
      names.map((name, i) => {
        const cell = row[i] ?? null
        return [name, cell === null || typeof cell === 'string' ? cell : JSON.stringify(cell)]
      }),
    ),
  )
}

async function ask(ns: ObjectRef, text: string, signal?: AbortSignal): Promise<EngineExecuteResponse> {
  return engineApi.execute(
    ns,
    { query: { language: PG_LANGUAGE, text }, limit: 5000, onError: 'stop' },
    signal,
  )
}

const schemaOf = (ref: ObjectRef): string => ref.path.find((s) => s.kind === 'schema')?.name ?? ''
const nameOf = (ref: ObjectRef): string => ref.path.at(-1)?.name ?? ''
const dbOf = (ref: ObjectRef): ObjectRef => ({
  server: ref.server,
  path: ref.path.filter((s) => s.kind === 'database'),
})

const bool = (v: string | null | undefined): boolean => v === 't' || v === 'true'

// ── sequences ───────────────────────────────────────────────────────────────────────────────────

export interface SequenceFacts {
  dataType: string
  start: string
  increment: string
  min: string
  max: string
  cache: string
  cycle: boolean
  owner: string
  /** The value last handed out; null when none was yet, or the role may not read it. */
  lastValue: string | null
  /** `table.column` the sequence belongs to (a serial or identity column); null for a free one. */
  ownedBy: string | null
  comment: string | null
}

/** Reads the sequence's settings and its last value; nothing here advances it. */
export function sequenceQuery(ref: ObjectRef): string {
  return `SELECT s.data_type::text AS data_type, s.start_value::text AS start_value,
  s.increment_by::text AS increment_by, s.min_value::text AS min_value, s.max_value::text AS max_value,
  s.cache_size::text AS cache_size, s.cycle, s.sequenceowner::text AS owner, s.last_value::text AS last_value,
  (SELECT quote_ident(t.relname) || '.' || quote_ident(a.attname)
     FROM pg_catalog.pg_depend d
     JOIN pg_catalog.pg_class t ON t.oid = d.refobjid
     JOIN pg_catalog.pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
    WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid
      AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.deptype IN ('a', 'i') LIMIT 1) AS owned_by,
  pg_catalog.obj_description(c.oid, 'pg_class') AS comment
FROM pg_catalog.pg_sequences s
JOIN pg_catalog.pg_namespace n ON n.nspname = s.schemaname
JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = s.sequencename AND c.relkind = 'S'
WHERE s.schemaname = ${pgText(schemaOf(ref))} AND s.sequencename = ${pgText(nameOf(ref))}`
}

export async function readSequence(ref: ObjectRef, signal?: AbortSignal): Promise<SequenceFacts | null> {
  const r = catalogRows((await ask(dbOf(ref), sequenceQuery(ref), signal)).statements[0])[0]
  if (r === undefined) return null
  return {
    dataType: r.data_type ?? '',
    start: r.start_value ?? '',
    increment: r.increment_by ?? '',
    min: r.min_value ?? '',
    max: r.max_value ?? '',
    cache: r.cache_size ?? '',
    cycle: bool(r.cycle),
    owner: r.owner ?? '',
    lastValue: r.last_value ?? null,
    ownedBy: r.owned_by ?? null,
    comment: r.comment ?? null,
  }
}

// ── functions and procedures ────────────────────────────────────────────────────────────────────

export interface RoutineArgument {
  name: string
  /** i: in, o: out, b: inout, v: variadic, t: a column of the returned table. */
  mode: 'i' | 'o' | 'b' | 'v' | 't'
  type: string
  /** The argument has a declared default, so a call may leave it out. */
  hasDefault?: boolean
}

export interface RoutineFacts {
  name: string
  kind: 'function' | 'procedure' | 'aggregate' | 'window'
  /** The argument list as the server prints it, with defaults. */
  arguments: string
  args: RoutineArgument[]
  /** null for a procedure. */
  returns: string | null
  returnsSet: boolean
  language: string
  volatility: 'immutable' | 'stable' | 'volatile'
  strict: boolean
  securityDefiner: boolean
  parallel: 'safe' | 'restricted' | 'unsafe'
  owner: string
  comment: string | null
  /** The body as stored (`prosrc`); for a C function the symbol name. */
  source: string
  /** CREATE OR REPLACE … as the server writes it; null for an aggregate. */
  definition: string | null
}

/**
 * The routine a tree node names. The tree's name is `name(identity arguments)`, which tells
 * overloads apart; the same text is built here from the catalog to find the one.
 */
export function routineCatalogQuery(ref: ObjectRef): string {
  return `SELECT p.proname::text AS name, p.prokind::text AS prokind,
  pg_catalog.pg_get_function_arguments(p.oid) AS arguments,
  pg_catalog.pg_get_function_result(p.oid) AS result, p.proretset, l.lanname::text AS language,
  p.provolatile::text AS volatility, p.proisstrict, p.prosecdef, p.proparallel::text AS parallel,
  pg_catalog.pg_get_userbyid(p.proowner)::text AS owner,
  pg_catalog.obj_description(p.oid, 'pg_proc') AS comment, p.prosrc AS source,
  p.pronargdefaults::text AS defaults,
  CASE WHEN p.prokind IN ('f', 'p') THEN pg_catalog.pg_get_functiondef(p.oid) END AS definition,
  (SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
            'name', coalesce(a.name, ''), 'mode', coalesce(a.mode::text, 'i'),
            'type', pg_catalog.format_type(a.type, NULL)) ORDER BY a.ord)::text
     FROM unnest(coalesce(p.proallargtypes, p.proargtypes::oid[]), p.proargnames, p.proargmodes)
          WITH ORDINALITY AS a(type, name, mode, ord)) AS args
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
JOIN pg_catalog.pg_language l ON l.oid = p.prolang
WHERE n.nspname = ${pgText(schemaOf(ref))}
  AND p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')' = ${pgText(nameOf(ref))}`
}

const VOLATILITY = { i: 'immutable', s: 'stable', v: 'volatile' } as const
const PARALLEL = { s: 'safe', r: 'restricted', u: 'unsafe' } as const
const PROKIND = { f: 'function', p: 'procedure', a: 'aggregate', w: 'window' } as const

/**
 * The arguments of a routine from the catalog's list. `defaults` is `pronargdefaults`: that many
 * of the last input arguments have a default (the server allows defaults only at the end).
 */
export function parseRoutineArgs(json: string | null, defaults = 0): RoutineArgument[] {
  if (json === null) return []
  let args: RoutineArgument[]
  try {
    const v: unknown = JSON.parse(json)
    if (!Array.isArray(v)) return []
    args = v.flatMap((a: unknown) => {
      if (a === null || typeof a !== 'object') return []
      const { name, mode, type } = a as Record<string, unknown>
      if (typeof type !== 'string') return []
      const m = typeof mode === 'string' && 'iobvt'.includes(mode) && mode.length === 1 ? mode : 'i'
      return [{ name: typeof name === 'string' ? name : '', mode: m as RoutineArgument['mode'], type }]
    })
  } catch {
    return []
  }
  let left = Number.isFinite(defaults) ? defaults : 0
  for (let i = args.length - 1; i >= 0 && left > 0; i--) {
    const a = args[i] as RoutineArgument
    if (!isInput(a)) continue
    a.hasDefault = true
    left--
  }
  return args
}

const isInput = (a: RoutineArgument): boolean => a.mode === 'i' || a.mode === 'b' || a.mode === 'v'

export async function readRoutine(ref: ObjectRef, signal?: AbortSignal): Promise<RoutineFacts | null> {
  const r = catalogRows((await ask(dbOf(ref), routineCatalogQuery(ref), signal)).statements[0])[0]
  if (r === undefined) return null
  const kind = PROKIND[(r.prokind ?? 'f') as keyof typeof PROKIND] ?? 'function'
  return {
    name: r.name ?? '',
    kind,
    arguments: r.arguments ?? '',
    args: parseRoutineArgs(r.args ?? null, Number(r.defaults ?? 0)),
    returns: kind === 'procedure' ? null : (r.result ?? null),
    returnsSet: bool(r.proretset),
    language: r.language ?? '',
    volatility: VOLATILITY[(r.volatility ?? 'v') as keyof typeof VOLATILITY] ?? 'volatile',
    strict: bool(r.proisstrict),
    securityDefiner: bool(r.prosecdef),
    parallel: PARALLEL[(r.parallel ?? 'u') as keyof typeof PARALLEL] ?? 'unsafe',
    owner: r.owner ?? '',
    comment: r.comment ?? null,
    source: r.source ?? '',
    definition: r.definition ?? null,
  }
}

/** One argument's entry in the Execute form. */
export interface CallValue {
  /**
   * `value`: the text as a constant of the argument's type; `empty`: the empty string, said
   * outright; `null`; `default`: left out, so that the declared default applies.
   */
  mode: 'value' | 'empty' | 'null' | 'default'
  text: string
}

/**
 * Why an entry of the Execute form cannot be written into the call:
 * `missing`: nothing was typed, and nothing is not a constant (the empty string has its own choice);
 * `no-default`: left out, but the argument declares no default;
 * `gap`: left out before an argument that is given, where the arguments have no names to say which
 * is which.
 */
export type CallProblem = 'missing' | 'no-default' | 'gap'

/** What an argument starts as in the form: left to its default where it has one. */
export const initialCallValue = (a: RoutineArgument): CallValue => ({
  mode: a.hasDefault === true ? 'default' : 'value',
  text: '',
})

/** Per input argument, what keeps the call from being written; null where the entry is fine. */
export function callProblems(
  facts: Pick<RoutineFacts, 'args'>,
  values: readonly CallValue[],
): (CallProblem | null)[] {
  const inputs = facts.args.filter(isInput)
  const named = inputs.every((a) => a.name !== '')
  const modes = inputs.map((_, i) => values[i]?.mode ?? 'default')
  const lastGiven = modes.findLastIndex((m) => m !== 'default')
  return inputs.map((a, i) => {
    const v = values[i] ?? { mode: 'default', text: '' }
    if (v.mode === 'value') return v.text === '' ? 'missing' : null
    if (v.mode !== 'default') return null
    if (a.hasDefault !== true) return 'no-default'
    return !named && i < lastGiven ? 'gap' : null
  })
}

/**
 * The statement that runs a routine with the given values: `SELECT * FROM f(…)` for a function,
 * `CALL p(…)` for a procedure. Values are written as constants cast to the argument's type, by
 * name when every argument has one (so one left to its default may be anywhere). An entry of mode
 * `value` with nothing typed is no constant and is left out like a default: `callProblems` says so
 * and the form does not offer the statement then. Nothing is run here: the statement goes to the
 * query page for the user to read and send.
 */
export function callStatement(
  ref: ObjectRef,
  facts: Pick<RoutineFacts, 'name' | 'kind' | 'args'>,
  values: readonly CallValue[],
): string {
  const inputs = facts.args.filter(isInput)
  const named = inputs.every((a) => a.name !== '')
  const parts: string[] = []
  let skipped = false
  inputs.forEach((a, i) => {
    const v = values[i] ?? { mode: 'default', text: '' }
    if (v.mode === 'default' || (v.mode === 'value' && v.text === '')) {
      skipped = true
      return
    }
    const constant =
      v.mode === 'null' ? `NULL::${a.type}` : `${pgText(v.mode === 'empty' ? '' : v.text)}::${a.type}`
    // after a gap positions no longer line up: from there on the name says which argument it is
    const passed = named && skipped ? `${pgName(a.name)} => ${constant}` : constant
    // the rest of the arguments as one array constant
    parts.push(a.mode === 'v' ? `VARIADIC ${passed}` : passed)
  })
  const schema = schemaOf(ref)
  const target = `${schema === '' ? '' : `${pgName(schema)}.`}${pgName(facts.name)}(${parts.join(', ')})`
  return facts.kind === 'procedure' ? `CALL ${target};` : `SELECT * FROM ${target};`
}

// ── types ───────────────────────────────────────────────────────────────────────────────────────

export interface TypeFacts {
  /** enum, composite, domain, range, multirange, base, pseudo. */
  kind: string
  owner: string
  comment: string | null
  /** Enum labels in their order. */
  labels: string[]
  /** Attributes of a composite type. */
  attributes: { name: string; type: string; comment: string | null }[]
  /** A domain's base type, default and constraints. */
  domain: {
    base: string
    notNull: boolean
    default: string | null
    constraints: { name: string; definition: string }[]
  } | null
  /** A range type's subtype and what goes with it. */
  range: {
    subtype: string
    multirange: string | null
    collation: string | null
    opclass: string | null
  } | null
}

const TYPTYPE: Readonly<Record<string, string>> = {
  e: 'enum',
  c: 'composite',
  d: 'domain',
  r: 'range',
  m: 'multirange',
  b: 'base',
  p: 'pseudo',
}

/** Five statements: the type, its enum labels, composite attributes, domain constraints, range. */
export function typeQuery(ref: ObjectRef): string {
  const where = `n.nspname = ${pgText(schemaOf(ref))} AND t.typname = ${pgText(nameOf(ref))}`
  const from = 'pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace'
  return [
    `SELECT t.typtype::text AS typtype, pg_catalog.pg_get_userbyid(t.typowner)::text AS owner,
  pg_catalog.obj_description(t.oid, 'pg_type') AS comment,
  CASE WHEN t.typtype = 'd' THEN pg_catalog.format_type(t.typbasetype, t.typtypmod) END AS base,
  t.typnotnull, t.typdefault
FROM ${from} WHERE ${where}`,
    `SELECT e.enumlabel::text AS label FROM pg_catalog.pg_enum e JOIN ${from} ON e.enumtypid = t.oid
WHERE ${where} ORDER BY e.enumsortorder`,
    `SELECT a.attname::text AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
  pg_catalog.col_description(a.attrelid, a.attnum) AS comment
FROM pg_catalog.pg_attribute a JOIN ${from} ON a.attrelid = t.typrelid
WHERE ${where} AND t.typtype = 'c' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
    `SELECT c.conname::text AS name, pg_catalog.pg_get_constraintdef(c.oid) AS definition
FROM pg_catalog.pg_constraint c JOIN ${from} ON c.contypid = t.oid WHERE ${where} ORDER BY c.conname`,
    `SELECT pg_catalog.format_type(r.rngsubtype, NULL) AS subtype,
  CASE WHEN r.rngmultitypid <> 0 THEN pg_catalog.format_type(r.rngmultitypid, NULL) END AS multirange,
  (SELECT c.collname::text FROM pg_catalog.pg_collation c WHERE c.oid = r.rngcollation) AS collation,
  (SELECT o.opcname::text FROM pg_catalog.pg_opclass o WHERE o.oid = r.rngsubopc) AS opclass
FROM pg_catalog.pg_range r JOIN ${from} ON r.rngtypid = t.oid WHERE ${where}`,
  ].join(';\n')
}

export async function readType(ref: ObjectRef, signal?: AbortSignal): Promise<TypeFacts | null> {
  const st = (await ask(dbOf(ref), typeQuery(ref), signal)).statements
  const head = catalogRows(st[0])[0]
  if (head === undefined) return null
  const kind = TYPTYPE[head.typtype ?? ''] ?? head.typtype ?? ''
  const range = catalogRows(st[4])[0]
  return {
    kind,
    owner: head.owner ?? '',
    comment: head.comment ?? null,
    labels: catalogRows(st[1]).map((r) => r.label ?? ''),
    attributes: catalogRows(st[2]).map((r) => ({
      name: r.name ?? '',
      type: r.type ?? '',
      comment: r.comment ?? null,
    })),
    domain:
      kind === 'domain'
        ? {
            base: head.base ?? '',
            notNull: bool(head.typnotnull),
            default: head.typdefault ?? null,
            constraints: catalogRows(st[3]).map((r) => ({
              name: r.name ?? '',
              definition: r.definition ?? '',
            })),
          }
        : null,
    range:
      range === undefined
        ? null
        : {
            subtype: range.subtype ?? '',
            multirange: range.multirange ?? null,
            collation: range.collation ?? null,
            opclass: range.opclass ?? null,
          },
  }
}

// ── what a table has beyond its description ─────────────────────────────────────────────────────

export interface RelationExtras {
  triggers: { name: string; definition: string; enabled: boolean; function: string }[]
  /** Tables that are partitions of this one, with their bounds. */
  partitions: { schema: string; name: string; bound: string }[]
  /** Tables this one inherits from, and tables that inherit from it (partitions are not repeated). */
  parents: { schema: string; name: string }[]
  children: { schema: string; name: string }[]
}

/** Three statements: triggers, the tables below it, the tables above it. */
export function relationExtrasQuery(ref: ObjectRef): string {
  const rel = `(SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = ${pgText(schemaOf(ref))} AND c.relname = ${pgText(nameOf(ref))})`
  return [
    `SELECT t.tgname::text AS name, pg_catalog.pg_get_triggerdef(t.oid, true) AS definition,
  t.tgenabled::text AS enabled, p.oid::pg_catalog.regprocedure::text AS function
FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
WHERE t.tgrelid = ${rel} AND NOT t.tgisinternal ORDER BY t.tgname`,
    `SELECT n.nspname::text AS schema, c.relname::text AS name, c.relispartition AS partition,
  pg_catalog.pg_get_expr(c.relpartbound, c.oid) AS bound
FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE i.inhparent = ${rel} ORDER BY n.nspname, c.relname`,
    `SELECT n.nspname::text AS schema, c.relname::text AS name
FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class c ON c.oid = i.inhparent
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE i.inhrelid = ${rel} AND NOT (SELECT relispartition FROM pg_catalog.pg_class WHERE oid = ${rel})
ORDER BY i.inhseqno`,
  ].join(';\n')
}

export async function readRelationExtras(ref: ObjectRef, signal?: AbortSignal): Promise<RelationExtras> {
  const st = (await ask(dbOf(ref), relationExtrasQuery(ref), signal)).statements
  const below = catalogRows(st[1])
  const named = (r: CatalogRow) => ({ schema: r.schema ?? '', name: r.name ?? '' })
  return {
    triggers: catalogRows(st[0]).map((r) => ({
      name: r.name ?? '',
      definition: r.definition ?? '',
      // 'D' is disabled; O (origin), R (replica) and A (always) fire
      enabled: r.enabled !== 'D',
      function: r.function ?? '',
    })),
    partitions: below.filter((r) => bool(r.partition)).map((r) => ({ ...named(r), bound: r.bound ?? '' })),
    children: below.filter((r) => !bool(r.partition)).map(named),
    parents: catalogRows(st[2]).map(named),
  }
}

// ── statements the pages hand to the query page ─────────────────────────────────────────────────

/** How many rows a query returns, without fetching them. */
export function countStatement(text: string): string {
  const body = text.trim().replace(/;+\s*$/, '')
  return `SELECT count(*) FROM (\n${body}\n) AS bma_count`
}

export const refreshMatviewStatement = (ref: ObjectRef): string =>
  `REFRESH MATERIALIZED VIEW ${pgQualified(ref)};`
