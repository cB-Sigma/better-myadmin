import type { ServerScope } from '@bettermyadmin/contracts'
import type { ContainerDescription, Cell as EngineCell, ObjectRef } from '@bettermyadmin/engine-api'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { ApiError } from '../../lib/api.ts'
import { adminApi } from '../../lib/engine/admin.ts'
import { qk } from '../../lib/queryKeys.ts'

/**
 * What the object pages show of a sequence, a routine, a type and a table's triggers and
 * partitions, read from the server's own answers (`objects/properties`, `objects/facts`, the
 * container description). Nothing here writes a statement: the call of a routine and the refresh
 * of a materialized view are written by the server (`objects/statement`) and shown as they come.
 * docs/architecture/18-multi-engine.md#what-the-object-pages-ask-for
 */

/** The server reads objects for this connection: the pages of sequences, routines and types have facts to show. */
export const readsObjectFacts = (scope: ServerScope | undefined): boolean =>
  scope?.neutral?.ports.includes('ddl') === true

type Values = Readonly<Record<string, EngineCell | undefined>>

const text = (v: EngineCell | undefined): string | null => (typeof v === 'string' ? v : null)
const str = (v: EngineCell | undefined): string => text(v) ?? ''
const bool = (v: EngineCell | undefined): boolean => v === 'true' || v === 't'
const items = (v: EngineCell | undefined): EngineCell[] =>
  v !== null && typeof v === 'object' && 'list' in v ? [...v.list] : []
const maps = (v: EngineCell | undefined): Values[] =>
  items(v).flatMap((i) => (i !== null && typeof i === 'object' && 'map' in i ? [i.map as Values] : []))

const gone = (e: unknown): boolean =>
  e instanceof ApiError && (e.envelope.kind === 'not-found' || e.status === 404)

/** The answer, or null where the object is not there (any more). */
async function orNull<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read
  } catch (e) {
    if (gone(e)) return null
    throw e
  }
}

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
  /** The column the sequence belongs to (a serial or identity column); null for a free one. */
  ownedBy: string | null
  comment: string | null
}

export function sequenceFacts(v: Values): SequenceFacts {
  return {
    dataType: str(v.dataType),
    start: str(v.start),
    increment: str(v.increment),
    min: str(v.min),
    max: str(v.max),
    cache: str(v.cache),
    cycle: bool(v.cycle),
    owner: str(v.owner),
    lastValue: text(v.lastValue),
    ownedBy: text(v.ownedBy) === '' ? null : text(v.ownedBy),
    comment: text(v.comment),
  }
}

/** Reads the sequence's settings and its last value; nothing here advances it. */
export async function readSequence(ref: ObjectRef): Promise<SequenceFacts | null> {
  const p = await orNull(adminApi.objectProperties(ref))
  return p === null ? null : sequenceFacts(p.values as Values)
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
  /** null: the engine's routines have no such property (as the three below). */
  volatility: 'immutable' | 'stable' | 'volatile' | null
  strict: boolean | null
  securityDefiner: boolean | null
  parallel: 'safe' | 'restricted' | 'unsafe' | null
  /** '' where the engine names none. */
  owner: string
  comment: string | null
  /** The body as stored; for a compiled function the symbol name. */
  source: string
  /** The statement that recreates it; null where the server writes none. */
  definition: string | null
}

const oneOf = <T extends string>(v: EngineCell | undefined, all: readonly T[], otherwise: T): T =>
  all.includes(v as T) ? (v as T) : otherwise

export function routineArguments(v: EngineCell | undefined): RoutineArgument[] {
  return maps(v).flatMap((a) => {
    const type = text(a.type)
    if (type === null) return []
    const arg: RoutineArgument = {
      name: str(a.name),
      mode: oneOf(a.mode, ['i', 'o', 'b', 'v', 't'] as const, 'i'),
      type,
    }
    if (bool(a.hasDefault)) arg.hasDefault = true
    return [arg]
  })
}

export function routineFacts(v: Values): RoutineFacts {
  const kind = oneOf(v.routineKind, ['function', 'procedure', 'aggregate', 'window'] as const, 'function')
  return {
    name: str(v.name),
    kind,
    arguments: str(v.arguments),
    args: routineArguments(v.args),
    returns: kind === 'procedure' ? null : text(v.returns),
    returnsSet: bool(v.returnsSet),
    language: str(v.language),
    // a fact the engine does not give is not shown, instead of being shown as its weakest value
    volatility:
      v.volatility == null
        ? null
        : oneOf(v.volatility, ['immutable', 'stable', 'volatile'] as const, 'volatile'),
    strict: v.strict == null ? null : bool(v.strict),
    securityDefiner: v.securityDefiner == null ? null : bool(v.securityDefiner),
    parallel:
      v.parallel == null ? null : oneOf(v.parallel, ['safe', 'restricted', 'unsafe'] as const, 'unsafe'),
    owner: str(v.owner),
    comment: text(v.comment),
    source: str(v.source),
    definition: text(v.definition),
  }
}

export async function readRoutine(ref: ObjectRef): Promise<RoutineFacts | null> {
  const f = await orNull(adminApi.objectFacts(ref))
  return f === null ? null : routineFacts(f.values as Values)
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

const isInput = (a: RoutineArgument): boolean => a.mode === 'i' || a.mode === 'b' || a.mode === 'v'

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

export type StatementValue = { value: string | null } | { default: true }

/** The entries of the form as the server takes them. An entry with nothing typed is left out like a default. */
export const callValues = (values: readonly CallValue[]): StatementValue[] =>
  values.map((v) =>
    v.mode === 'null'
      ? { value: null }
      : v.mode === 'empty'
        ? { value: '' }
        : v.mode === 'value' && v.text !== ''
          ? { value: v.text }
          : { default: true },
  )

/**
 * The statement that calls the routine with what the form holds, as the server writes it; ''
 * until the first answer, and while the form has a problem. Asked again a moment after the
 * last keystroke.
 */
export function useCallStatement(target: ObjectRef, values: readonly CallValue[], ready: boolean): string {
  const wanted = JSON.stringify(callValues(values))
  const [settled, setSettled] = useState(wanted)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(wanted), 250)
    return () => clearTimeout(timer)
  }, [wanted])
  const q = useQuery({
    queryKey: qk.engineObjectStatement(target, 'invoke', settled),
    queryFn: () => adminApi.objectStatement(target, 'invoke', JSON.parse(settled) as StatementValue[]),
    enabled: ready,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: false,
  })
  return ready && settled === wanted && !q.isPlaceholderData ? (q.data ?? '') : ''
}

/**
 * A statement about an object that takes no values: `refresh` of a stored query result, `select`
 * of a record container's records. `text` is undefined until it is known and where there is none;
 * `waiting` while the answer is on its way.
 */
export function useObjectStatement(
  target: ObjectRef,
  action: 'refresh' | 'select',
  enabled: boolean,
): { text: string | undefined; waiting: boolean } {
  const q = useQuery({
    queryKey: qk.engineObjectStatement(target, action),
    queryFn: () => adminApi.objectStatement(target, action),
    enabled,
    staleTime: 300_000,
    retry: false,
  })
  return { text: q.data, waiting: q.isLoading }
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
  /** The statement that makes the type, where the engine gives it with the facts. */
  definition: string | null
}

export function typeFacts(v: Values): TypeFacts {
  const kind = str(v.typeKind)
  const subtype = text(v.subtype)
  return {
    kind,
    owner: str(v.owner),
    comment: text(v.comment),
    definition: text(v.definition),
    labels: items(v.labels).flatMap((l) => (typeof l === 'string' ? [l] : [])),
    attributes: maps(v.attributes).map((a) => ({
      name: str(a.name),
      type: str(a.type),
      comment: text(a.comment),
    })),
    // a type over another one: PostgreSQL's domain, SQL Server's alias type
    domain:
      kind === 'domain' || text(v.base) !== null
        ? {
            base: str(v.base),
            notNull: bool(v.notNull),
            default: text(v.default),
            constraints: maps(v.constraints).map((c) => ({
              name: str(c.name),
              definition: str(c.definition),
            })),
          }
        : null,
    range:
      subtype === null
        ? null
        : {
            subtype,
            multirange: text(v.multirange),
            collation: text(v.collation),
            opclass: text(v.opclass),
          },
  }
}

export async function readType(ref: ObjectRef): Promise<TypeFacts | null> {
  const f = await orNull(adminApi.objectFacts(ref))
  return f === null ? null : typeFacts(f.values as Values)
}

// ── what a table has beyond its columns ─────────────────────────────────────────────────────────

export interface RelationExtras {
  triggers: { name: string; definition: string; enabled: boolean; function: string }[]
  /** Tables that are partitions of this one, with their bounds. */
  partitions: { schema: string; name: string; bound: string }[]
  /** Tables this one inherits from, and tables that inherit from it (partitions are not repeated). */
  parents: { schema: string; name: string }[]
  children: { schema: string; name: string }[]
}

const named = (ref: ObjectRef): { schema: string; name: string } => ({
  schema: ref.path.find((s) => s.kind === 'schema')?.name ?? '',
  name: ref.path.at(-1)?.name ?? '',
})

/** Triggers, partitions and inheritance as the description carries them; empty where the engine reports none. */
export function relationExtras(
  d: Pick<ContainerDescription, 'triggers' | 'partitioning' | 'inheritance'>,
): RelationExtras {
  return {
    triggers: (d.triggers ?? []).map((tr) => ({
      name: tr.name,
      definition: tr.definition ?? '',
      enabled: tr.enabled,
      function: tr.routine ?? '',
    })),
    partitions: (d.partitioning?.children ?? []).map((c) => ({ ...named(c.ref), bound: c.bound ?? '' })),
    parents: (d.inheritance?.parents ?? []).map(named),
    children: (d.inheritance?.children ?? []).map(named),
  }
}
