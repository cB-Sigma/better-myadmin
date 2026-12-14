/**
 * Definitions SQLite keeps as text, as the parts of a form (`PropertySpec.parts`): a table
 * constraint and the key of an index. The engine takes the text apart and puts it together, so a
 * page shows fields and writes no statement. A definition the parts cannot carry whole (a key with
 * a collation, an ON CONFLICT clause) is not taken apart and stays text.
 */
import type { Cell, DefinitionParts, DefinitionPartsSpec } from '@bettermyadmin/engine-api'
import {
  REFERENCE_ACTIONS,
  type ReferenceAction,
  lexSqlite,
  quoteSqliteName,
  readTableDefinition,
  significant,
  unquoteSqliteName,
  writeReference,
} from '@bettermyadmin/sqlite-sql'
import { SqliteEngineError } from '../errors.ts'

const refuse = (message: string): never => {
  throw new SqliteEngineError('other', message)
}

export type Shape = 'constraint' | 'index-key'

export type ConstraintParts =
  | { type: 'primary' | 'unique'; columns: string[] }
  | { type: 'check'; expression: string }
  | {
      type: 'foreign'
      columns: string[]
      /** Always empty: a reference stays inside its schema. Carried because the form of a reference has the field. */
      refSchema: string
      refTable: string
      refColumns: string[]
      onUpdate: ReferenceAction
      onDelete: ReferenceAction
      deferrable: '' | 'deferrable' | 'deferred'
    }

export interface IndexColumn {
  /** A column name or an expression, with any COLLATE, as SQL. */
  expression: string
  /** A column by its plain name, in place of an expression: what a form sends for a row that names a column. */
  column?: string
  descending: boolean
}

const choices = (...pairs: [string, string][]) => pairs.map(([value, label]) => ({ value, label }))
const ACTION_LABELS: Record<ReferenceAction, string> = {
  'NO ACTION': 'Refuse (NO ACTION)',
  RESTRICT: 'Refuse at once (RESTRICT)',
  CASCADE: 'Do the same (CASCADE)',
  'SET NULL': 'Set to NULL',
  'SET DEFAULT': 'Set to the default',
}
const ACTIONS = REFERENCE_ACTIONS.map((value) => ({ value, label: ACTION_LABELS[value] }))

const SPECS: Record<Shape, DefinitionPartsSpec> = {
  constraint: {
    shape: 'constraint',
    choices: {
      type: choices(
        ['primary', 'Primary key'],
        ['unique', 'Unique'],
        ['foreign', 'Foreign key'],
        ['check', 'Check'],
      ),
      onUpdate: ACTIONS,
      onDelete: ACTIONS,
      deferrable: choices(
        ['', 'Checked at once'],
        ['deferrable', 'Can be deferred'],
        ['deferred', 'Deferred to the end of the transaction'],
      ),
    },
    // what SQLite has no word for (INCLUDE, NOT VALID, MATCH FULL) is no part: a form does not offer it
    blank: {
      primary: { type: 'primary', columns: [] },
      unique: { type: 'unique', columns: [] },
      foreign: {
        type: 'foreign',
        columns: [],
        refSchema: '',
        refTable: '',
        refColumns: [],
        onUpdate: 'NO ACTION',
        onDelete: 'NO ACTION',
        deferrable: '',
      },
      check: { type: 'check', expression: '' },
    },
  },
  'index-key': {
    shape: 'index-key',
    choices: {},
    blank: { '': { columns: [{ expression: '', descending: false }] } },
  },
}

const SHAPES: Record<string, Record<string, Shape>> = {
  constraint: { definition: 'constraint' },
  index: { columns: 'index-key' },
}
export const sqliteShapeOf = (kind: string, property: string): Shape | undefined => SHAPES[kind]?.[property]
export const sqlitePartsSpec = (shape: Shape): DefinitionPartsSpec => SPECS[shape]

const names = (columns: readonly string[]) => columns.map(quoteSqliteName).join(', ')

function composeConstraint(p: ConstraintParts): string {
  switch (p.type) {
    case 'primary':
      return `PRIMARY KEY (${names(p.columns)})`
    case 'unique':
      return `UNIQUE (${names(p.columns)})`
    case 'check':
      return `CHECK (${p.expression})`
    case 'foreign':
      return `FOREIGN KEY (${names(p.columns)}) ${writeReference({
        table: p.refTable,
        columns: p.refColumns,
        onUpdate: p.onUpdate,
        onDelete: p.onDelete,
        deferrable: p.deferrable,
        match: null,
      })}`
  }
}

/** The text as SQLite's parser sees it: names without their quotes, words in one case, no layout. */
const canon = (text: string): string =>
  significant(lexSqlite(text.trim().replace(/;$/, '')))
    .map((s) => unquoteSqliteName(s.token.text).toLowerCase())
    .join(' ')

function readConstraint(text: string): ConstraintParts | null {
  const def = readTableDefinition(`CREATE TABLE t (x, ${text.trim().replace(/;$/, '')})`)
  const c = def?.constraints[0]
  if (def === null || c === undefined || def.constraints.length !== 1 || c.name !== null) return null
  switch (c.type) {
    case 'primary':
    case 'unique':
      return { type: c.type, columns: c.columns }
    case 'check':
      return { type: 'check', expression: c.expression ?? '' }
    case 'foreign': {
      const r = c.references
      if (r === null) return null
      return {
        type: 'foreign',
        columns: c.columns,
        refSchema: '',
        refTable: r.table,
        refColumns: r.columns ?? [],
        onUpdate: r.onUpdate,
        onDelete: r.onDelete,
        deferrable: r.deferrable,
      }
    }
    default:
      return null
  }
}

/** The parts of a constraint, or null when the form could not write the same constraint back. */
function parseConstraint(text: string): ConstraintParts | null {
  const parts = readConstraint(text)
  if (parts === null) return null
  // a check is its expression as written; everything else must read the same token for token
  if (parts.type === 'check') return canon(text).startsWith('check (') ? parts : null
  return canon(text) === canon(composeConstraint(parts)) ? parts : null
}

const composeIndexColumns = (columns: readonly IndexColumn[]): string =>
  columns
    .map((c) => ({
      ...c,
      expression: c.column !== undefined ? quoteSqliteName(c.column) : c.expression.trim(),
    }))
    .filter((c) => c.expression !== '')
    .map((c) => `${c.expression}${c.descending ? ' DESC' : ''}`)
    .join(', ')

/** The terms of a key between its top-level commas. */
export function splitTerms(text: string): string[] {
  const sig = significant(lexSqlite(text))
  const out: string[] = []
  let start = 0
  for (const s of sig) {
    if (s.depth === 0 && s.token.text === ',') {
      out.push(text.slice(start, s.token.start).trim())
      start = s.token.end
    }
  }
  const last = text.slice(start).trim()
  if (last !== '') out.push(last)
  return out
}

function parseIndexColumns(text: string): IndexColumn[] {
  return splitTerms(text).map((term) => {
    const sig = significant(lexSqlite(term))
    const last = sig[sig.length - 1]
    if (last !== undefined && last.depth === 0 && (last.word === 'desc' || last.word === 'asc'))
      return { expression: term.slice(0, last.token.start).trim(), descending: last.word === 'desc' }
    return { expression: term, descending: false }
  })
}

type Json = Record<string, unknown>
const isJson = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const flag = (v: unknown): boolean => v === true || v === 'true'
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(str) : [])
const one = <T extends string>(v: unknown, allowed: readonly T[], what: string): T =>
  allowed.includes(v as T) ? (v as T) : refuse(`"${str(v)}" is no ${what}`)

function constraintOf(j: Json): ConstraintParts {
  const type = one(j.type, ['primary', 'unique', 'check', 'foreign'] as const, 'kind of constraint')
  if (type === 'check') return { type, expression: str(j.expression) }
  if (type !== 'foreign') return { type, columns: strs(j.columns) }
  return {
    type,
    columns: strs(j.columns),
    refSchema: '',
    refTable: str(j.refTable),
    refColumns: strs(j.refColumns),
    onUpdate: one(j.onUpdate ?? 'NO ACTION', REFERENCE_ACTIONS, 'action of a reference'),
    onDelete: one(j.onDelete ?? 'NO ACTION', REFERENCE_ACTIONS, 'action of a reference'),
    deferrable: one(j.deferrable ?? '', ['', 'deferrable', 'deferred'] as const, 'time of the check'),
  }
}

export function partsOfText(shape: Shape, text: string): DefinitionParts | null {
  if (shape === 'constraint') return parseConstraint(text)
  return { columns: text.trim() === '' ? [] : parseIndexColumns(text) }
}

export function textOfParts(shape: Shape, parts: DefinitionParts): string {
  if (!isJson(parts)) return refuse('The parts of a definition are an object')
  if (shape === 'constraint') {
    const p = constraintOf(parts)
    if (p.type === 'check')
      return p.expression.trim() === '' ? refuse('A check needs its condition') : composeConstraint(p)
    if (p.columns.length === 0) return refuse('A key needs at least one column')
    if (
      p.type === 'foreign' &&
      (p.refTable.trim() === '' || (p.refColumns.length > 0 && p.refColumns.length !== p.columns.length))
    )
      return refuse('A foreign key needs its columns, the table it points at and as many columns there')
    return composeConstraint(p)
  }
  const columns = (Array.isArray(parts.columns) ? parts.columns : []).filter(isJson).map(
    (c): IndexColumn => ({
      expression: str(c.expression),
      ...(str(c.column) !== '' ? { column: str(c.column) } : {}),
      descending: flag(c.descending),
    }),
  )
  const text = composeIndexColumns(columns)
  return text === '' ? refuse('An index needs at least one column or expression') : text
}

function plain(c: Cell): unknown {
  if (c === null || typeof c === 'string') return c
  if ('list' in c) return c.list.map(plain)
  if ('map' in c) return Object.fromEntries(Object.entries(c.map).map(([k, v]) => [k, plain(v)]))
  return null
}

/** The value of a field that has parts, as text: a page sends the text itself, or the parts as a record. */
export function definitionOfCell(shape: Shape, value: Cell | undefined): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value === '' ? null : value
  if (!('map' in value)) return null
  return textOfParts(shape, plain(value) as DefinitionParts)
}
