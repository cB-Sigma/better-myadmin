/**
 * What the object kinds of ./kinds.ts share: form values, addresses, quoting, extended properties
 * (comments) and the way a change runs.
 */
import type { Cell, NativeQuery, ObjectRef, PropertySpec } from '@bettermyadmin/engine-api'
import type { ObjectKindSpec } from '@bettermyadmin/engine-api/server'
import { quoteConstant, quoteName } from '@bettermyadmin/mssql-sql'
import { MSSQL_TSQL } from '../../descriptor/index.ts'
import { MssqlEngineError } from '../errors.ts'
import type { MssqlSession } from '../session.ts'

export const q = quoteName
export const lit = quoteConstant
const qn = (schema: string, name: string): string => `${q(schema)}.${q(name)}`

export const refuse = (message: string, sqlState?: string): never => {
  throw new MssqlEngineError('other', message, sqlState !== undefined ? { sqlState } : {})
}
export const missing = (what: string): never => {
  throw new MssqlEngineError('not-found', `There is no ${what}`)
}
/** No statement of this sort is written for the object: the route answers "not available". */
const unsupported = (message: string): never => refuse(message, '0A000')

// ── cells ──────────────────────────────────────────────────────────────────────────────────────

export const str = (c: Cell | undefined): string => (typeof c === 'string' ? c : '')
export const orNull = (c: Cell | undefined): string | null => (typeof c === 'string' ? c : null)
export const bit = (c: Cell | undefined): boolean => c === '1'
const flag = (b: boolean): Cell => (b ? 'true' : 'false')

// ── form values ────────────────────────────────────────────────────────────────────────────────

export type Values = Readonly<Record<string, Cell>>

const text = (v: Values, name: string): string | null => {
  const c = v[name]
  return typeof c === 'string' && c.trim() !== '' ? c : null
}
export const need = (v: Values, name: string, label: string): string =>
  text(v, name) ?? refuse(`${label} is required`)
export const yes = (v: Values, name: string): boolean => v[name] === 'true'
export const whole = (v: Values, name: string, label: string): string | null => {
  const t = text(v, name)
  if (t === null) return null
  if (!/^-?\d{1,38}$/.test(t.trim())) refuse(`${label} is a whole number`)
  return t.trim()
}
export const items = (v: Values, name: string): Values[] => {
  const c = v[name]
  if (c === null || c === undefined) return []
  if (typeof c !== 'object' || !('list' in c)) return refuse(`"${name}" is a list`)
  return c.list.map((i) =>
    i !== null && typeof i === 'object' && 'map' in i ? i.map : refuse(`"${name}" is a list of records`),
  )
}
export const listOf = (rows: readonly Record<string, Cell>[]): Cell => ({
  list: rows.map((map) => ({ map })),
})
/** Null and the empty text are the same value of a form. */
export const same = (a: Cell | undefined, b: Cell | undefined): boolean => {
  const norm = (c: Cell | undefined) => (c === undefined || c === null || c === '' ? null : JSON.stringify(c))
  return norm(a) === norm(b)
}
/** One word of a fixed set, as the statement takes it. */
const oneOf = (value: string, allowed: readonly string[], what: string): string => {
  const w = value.trim().toUpperCase().replace(/\s+/g, ' ')
  return allowed.includes(w) ? w : refuse(`"${value}" is no ${what}`)
}
/** A name written with dots and brackets (`[dbo].[t]`, `dbo.t`, `t`) checked for balance; kept as written. */
export const expression = (v: Values, name: string): string | null => {
  const t = text(v, name)
  return t === null ? null : t.trim()
}

/** `(x)`: an expression in parentheses, unless a pair already encloses all of it. */
export function paren(expr: string): string {
  const e = expr.trim()
  if (e.startsWith('(')) {
    let depth = 0
    let inString = false
    for (let i = 0; i < e.length; i++) {
      const c = e[i]
      if (inString) {
        if (c === "'") inString = false
        continue
      }
      if (c === "'") inString = true
      else if (c === '(') depth++
      else if (c === ')') {
        depth--
        if (depth === 0) {
          if (i === e.length - 1) return e
          break
        }
      }
    }
  }
  return `(${e})`
}

// ── property specs ─────────────────────────────────────────────────────────────────────────────

type Extra = Partial<PropertySpec>
export const p = (
  type: PropertySpec['type'],
  name: string,
  label: string,
  extra: Extra = {},
): PropertySpec => ({ name, label, type, ...extra })
export const choices = (...values: (string | [string, string])[]) =>
  values.map((v) => (typeof v === 'string' ? { value: v, label: v } : { value: v[0], label: v[1] }))
export const NAME = p('text', 'name', 'Name', { required: true })
export const SCHEMA = p('text', 'schema', 'Schema', {
  on: ['alter'],
  help: 'Another schema moves the object (ALTER SCHEMA … TRANSFER).',
})
export const COMMENT = p('textarea', 'comment', 'Comment', {
  help: 'Kept as the extended property MS_Description.',
})

// ── addresses ──────────────────────────────────────────────────────────────────────────────────

export type Level = 'server' | 'database' | 'schema' | 'table'

export interface Address {
  database: string
  schema: string | null
  /** The table or view an index, a constraint or a trigger is on. */
  table: string | null
  name: string
}

export interface Listed {
  name: string
  values: Record<string, Cell>
  features?: string[]
}

export interface Kind {
  spec: ObjectKindSpec
  level: Level
  /** Values `read` gives that are no field of the form: sent back with the others, they are not written. */
  reads?: readonly string[]
  /** The objects below `parent` (its `name` is ''), with the values of the list's columns. */
  list(s: MssqlSession, parent: Address): Promise<Listed[]>
  read(s: MssqlSession, a: Address): Promise<Record<string, Cell>>
  /** One batch per string. */
  create(s: MssqlSession, a: Address, v: Values, options: Values): Promise<string[]>
  alter(s: MssqlSession, a: Address, v: Values): Promise<string[]>
  drop(s: MssqlSession, a: Address, options: Values): Promise<string[]>
  /** The reference an object of this name has after a change (a rename, a move). */
}

export const queries = (texts: readonly string[]): NativeQuery[] =>
  texts.map((text) => ({ language: MSSQL_TSQL, text }))

/**
 * What a statement of a change costs, by what it is: SQL Server gives no plan of a change, so the
 * classes are those the statement always has. The gravest first.
 */
const COSTS: readonly (readonly [RegExp, readonly string[], string])[] = [
  [
    /^\s*DROP\s+DATABASE\b/i,
    ['destructive', 'non-transactional'],
    'The database and everything in it are removed. This cannot be rolled back.',
  ],
  [
    /^\s*(CREATE|ALTER)\s+DATABASE\b/i,
    ['non-transactional'],
    'A statement about a database runs alone and cannot be rolled back.',
  ],
  [/^\s*DROP\s+TABLE\b/i, ['destructive'], 'The table and its rows are removed.'],
  [/^\s*TRUNCATE\s+TABLE\b/i, ['destructive'], 'Every row of the table is removed.'],
  [
    /^\s*ALTER\s+TABLE\b[\s\S]*?\bDROP\s+COLUMN\b/i,
    ['destructive'],
    'The column and its values are removed.',
  ],
  [
    /^\s*DROP\s+(SCHEMA|VIEW|PROC|PROCEDURE|FUNCTION|TRIGGER|SEQUENCE|SYNONYM|TYPE)\b/i,
    ['destructive'],
    'The object is removed.',
  ],
  [
    /^\s*ALTER\s+TABLE\b[\s\S]*?\bALTER\s+COLUMN\b/i,
    ['rewrite', 'long-lock'],
    'Every row is checked, and written again where the stored form changes; the table is locked meanwhile.',
  ],
  [
    /^\s*CREATE\s+(UNIQUE\s+)?(CLUSTERED\s+|NONCLUSTERED\s+)?(COLUMNSTORE\s+)?INDEX\b/i,
    ['scan', 'long-lock'],
    'The index is built from the rows; writes to the table wait meanwhile.',
  ],
  [
    /^\s*ALTER\s+TABLE\b[\s\S]*?\bADD\s+(CONSTRAINT\s+\S+\s+)?(PRIMARY\s+KEY|UNIQUE)\b/i,
    ['scan', 'long-lock'],
    'The index of the key is built from the rows; writes to the table wait meanwhile.',
  ],
  [
    /^\s*ALTER\s+TABLE\b[\s\S]*?\bADD\s+(CONSTRAINT\s+\S+\s+)?(FOREIGN\s+KEY|CHECK)\b/i,
    ['scan'],
    'The rows there are are checked against the constraint.',
  ],
  [/^\s*SELECT\b[\s\S]*?\bINTO\b|^\s*INSERT\b/i, ['scan'], 'Rows are read and written.'],
]

/** The statements of a change, each with what it costs (`NativeQuery.step`). */
export const planned = (texts: readonly string[]): NativeQuery[] =>
  texts.map((text) => {
    const cost = COSTS.find(([re]) => re.test(text))
    return {
      language: MSSQL_TSQL,
      text,
      step: {
        classes: [...(cost?.[1] ?? ['metadata'])],
        note: cost?.[2] ?? 'Only the catalogue changes.',
        warnings: [],
        statement: text,
      },
    }
  })

/** Everything below a database is changed on a connection to that database. */
export function inDatabase(s: MssqlSession, database: string): void {
  if (s.database.toLowerCase() !== database.toLowerCase())
    refuse(`This connection is to the database "${s.database}"; "${database}" needs a connection of its own`)
}

function serverOf(s: MssqlSession, ref: ObjectRef): void {
  if (ref.server !== s.server.index) refuse('The reference belongs to another server')
}

// ── running ────────────────────────────────────────────────────────────────────────────────────

/** Statements the server refuses inside a transaction. */
export const runsAlone = (batch: string): boolean =>
  /^\s*(CREATE|ALTER|DROP)\s+DATABASE\b/i.test(batch) ||
  /^\s*ALTER\s+AUTHORIZATION\s+ON\s+DATABASE\b/i.test(batch)

/**
 * Runs the batches in order. In one transaction where every batch allows it, so a change that
 * fails leaves nothing behind; inside a transaction the session already has, as a part of it.
 */
export async function runBatches(s: MssqlSession, batches: readonly string[], label = 'ddl'): Promise<void> {
  if (batches.length === 0) return
  if (batches.some(runsAlone)) {
    if (s.conn.inTransaction)
      refuse(
        `${(batches.find(runsAlone) as string).trim().split(/\s+/, 2).join(' ')} cannot run inside a transaction`,
      )
    for (const b of batches) await s.rows(b, undefined, label)
    return
  }
  if (s.conn.inTransaction) {
    for (const b of batches) await s.rows(b, undefined, label)
    return
  }
  // with XACT_ABORT a statement that fails ends the transaction, whatever its severity
  await s.rows('SET XACT_ABORT ON; BEGIN TRANSACTION', undefined, label)
  try {
    for (const b of batches) await s.rows(b, undefined, label)
    await s.rows('COMMIT TRANSACTION', undefined, label)
  } catch (e) {
    await s.rows('IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION', undefined, label).catch(() => {})
    throw e
  } finally {
    await s.rows('SET XACT_ABORT OFF', undefined, label).catch(() => {})
  }
}

// ── comments ───────────────────────────────────────────────────────────────────────────────────

/** The levels of an extended property: `['SCHEMA', 'dbo'], ['TABLE', 't'], ['COLUMN', 'c']`; none for the database. */
export type PropertyLevels = readonly (readonly [string, string])[]

/** The statement that makes the MS_Description of an object `to`, from `from`; none when they are the same. */
export function commentStatements(levels: PropertyLevels, from: string | null, to: string | null): string[] {
  const a = from === '' ? null : from
  const b = to === '' ? null : to
  if (a === b) return []
  const at = levels
    .map(([type, name], i) => `, @level${i}type = N'${type}', @level${i}name = ${lit(name)}`)
    .join('')
  if (b === null) return [`EXEC sys.sp_dropextendedproperty @name = N'MS_Description'${at}`]
  const proc = a === null ? 'sp_addextendedproperty' : 'sp_updateextendedproperty'
  return [`EXEC sys.${proc} @name = N'MS_Description', @value = ${lit(b)}${at}`]
}

/** `EXEC sp_rename`: the object by its qualified name, the new name plain. */
export const rename = (
  qualified: string,
  to: string,
  type?: 'COLUMN' | 'INDEX' | 'OBJECT' | 'USERDATATYPE',
) =>
  `EXEC sys.sp_rename @objname = ${lit(qualified)}, @newname = ${lit(to)}${type !== undefined ? `, @objtype = N'${type}'` : ''}`

export const transfer = (toSchema: string, schema: string, name: string, type?: 'TYPE') =>
  `ALTER SCHEMA ${q(toSchema)} TRANSFER ${type === 'TYPE' ? 'TYPE::' : ''}${qn(schema, name)}`

// Under names of this engine: another engine exports helpers of the same name for its own SQL.
export const mssqlUnsupported = unsupported
export const mssqlServerOf = serverOf
export const mssqlOneOf = oneOf
export const mssqlQn = qn
export const mssqlFlag = flag
export const mssqlText = text
