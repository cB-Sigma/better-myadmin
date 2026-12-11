/**
 * What the parts of the planner share: the two states by key, the statements collected so far with
 * the phase each belongs to, and the objects that have to be dropped and created again.
 */
import { type DbObject, PgVersion } from '@bettermyadmin/pg-ddl'
import { qi, qn } from './sql.ts'
import type { PlanOptions, Safety } from './types.ts'

/**
 * The order of a plan. Renames come first so that everything after them uses the new names; what
 * is in the way is dropped; what the altered tables may need (types, sequences, functions) is
 * created; tables and the like are altered; what may need the altered tables (indexes, constraints,
 * views, triggers) is created; and what only makes sense at the end follows.
 */
export const Phase = {
  rename: 10,
  drop: 20,
  createEarly: 30,
  alter: 40,
  createLate: 50,
  post: 60,
  dropLast: 70,
} as const
export type Phase = (typeof Phase)[keyof typeof Phase]

export interface Entry {
  phase: number
  sql: string
  safety: Safety[]
  note: string
  object: string
  /** key of the object the statement alters: dropped from the plan when that object is recreated */
  owner: string | null
}

/** Kinds that are created before tables are altered: a new column may be of a new type. */
export const EARLY_KINDS: ReadonlySet<string> = new Set([
  'schema',
  'extension',
  'collation',
  'foreignDataWrapper',
  'server',
  'userMapping',
  'type',
  'function',
  'language',
  'accessMethod',
  'operator',
  'operatorFamily',
  'operatorClass',
  'transform',
  'conversion',
  'textSearchParser',
  'textSearchTemplate',
  'cast',
  'textSearchDictionary',
  'textSearchConfiguration',
  'sequence',
])

/** Where a kind stands when nothing else decides: the order of creation, reversed for drops. */
export const KIND_ORDER: Record<string, number> = {
  schema: 0,
  extension: 1,
  collation: 2,
  foreignDataWrapper: 3,
  server: 4,
  userMapping: 5,
  type: 6,
  function: 7,
  language: 7.5,
  accessMethod: 8,
  operator: 9,
  operatorFamily: 9.3,
  operatorClass: 9.6,
  transform: 10,
  conversion: 10.2,
  cast: 10.3,
  textSearchParser: 10.4,
  textSearchTemplate: 10.6,
  textSearchDictionary: 11,
  textSearchConfiguration: 12,
  sequence: 13,
  table: 14,
  view: 16,
  materializedView: 17,
  constraint: 20,
  index: 21,
  statistics: 23,
  rule: 24,
  trigger: 25,
  policy: 26,
  publication: 27,
  defaultPrivileges: 28,
  systemPrivileges: 28.5,
  eventTrigger: 29,
}

/** A function's body in the SQL standard's form is parsed when the function is created. */
export const hasParsedBody = (o: DbObject): boolean =>
  o.kind === 'function' && o.def !== null && !/\nAS /.test(o.def)

export const isEarly = (o: DbObject): boolean => EARLY_KINDS.has(o.kind) && !hasParsedBody(o)

/** How statements and messages name an object. */
export function describeObject(o: DbObject): string {
  switch (o.kind) {
    case 'constraint':
    case 'trigger':
    case 'rule':
    case 'policy':
      return `${o.kind} ${qi(o.name)} on ${qn(o.tableSchema, o.tableName)}`
    case 'function':
      return `${FUNCTION_WORD[o.variety].toLowerCase()} ${qn(o.schema, o.name)}(${o.identityArguments})`
    case 'materializedView':
      return `materialized view ${qn(o.schema, o.name)}`
    case 'eventTrigger':
      return `event trigger ${qi(o.name)}`
    case 'defaultPrivileges':
      return `default privileges of ${qi(o.role)}${o.schema === null ? '' : ` in schema ${qi(o.schema)}`}`
    case 'type':
      return `${o.variety === 'd' ? 'domain' : 'type'} ${qn(o.schema, o.name)}`
    default:
      return `${o.kind} ${qn(o.schema, o.name)}`
  }
}

export const FUNCTION_WORD = { f: 'FUNCTION', w: 'FUNCTION', p: 'PROCEDURE', a: 'AGGREGATE' } as const

export class PlanContext {
  readonly version: PgVersion
  readonly entries: Entry[] = []
  readonly warnings: string[] = []
  readonly refused: string[] = []
  /** current objects, with the names the renames gave them */
  readonly current = new Map<string, DbObject>()
  readonly desired = new Map<string, DbObject>()
  /** key of what is dropped and created again, with the reason */
  readonly recreate = new Map<string, string>()
  /** current objects another statement takes care of: not dropped on their own */
  readonly consumed = new Set<string>()

  constructor(readonly options: PlanOptions) {
    this.version = new PgVersion(options.versionNum)
  }

  add(
    phase: number,
    o: DbObject | string,
    sql: string,
    safety: Safety | Safety[],
    note: string,
    owner: string | null = typeof o === 'string' ? null : o.key,
  ): void {
    this.entries.push({
      phase,
      sql,
      safety: Array.isArray(safety) ? safety : [safety],
      note,
      object: typeof o === 'string' ? o : describeObject(o),
      owner,
    })
  }

  /** Current objects that need this one, directly. */
  dependents(key: string): DbObject[] {
    const out: DbObject[] = []
    for (const o of this.current.values()) {
      if (o.key === key) continue
      if (o.deps.includes(key)) out.push(o)
      else if (o.kind === 'table' && (o.defaultDeps.includes(key) || o.checkDeps.includes(key))) out.push(o)
    }
    return out
  }
}
