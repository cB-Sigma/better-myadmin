import {
  type Cell,
  type Filter,
  isFilterAnd,
  isFilterNot,
  isFilterOr,
  isFilterRaw,
  isFilterText,
} from '@bettermyadmin/engine-api'
import { escapeSqliteLike, lexSqlite, quoteSqliteName } from '@bettermyadmin/sqlite-sql'
import { SQLITE_SQL } from '../descriptor/index.ts'
import { SqliteEngineError } from './errors.ts'
import type { SqlValue } from './protocol.ts'
import type { TypeSpec } from './types.ts'
import { bindOf } from './values.ts'

/** Parameters of a statement being built: `?1`, `?2`, … */
export class SqliteParams {
  readonly values: SqlValue[] = []
  add(v: SqlValue): string {
    this.values.push(v)
    return `?${this.values.length}`
  }
}

export interface FilterColumn {
  name: string
  declared: string
  spec: TypeSpec
}

/**
 * A raw filter as text that can stand inside parentheses: its own parentheses are balanced, it
 * holds no statement separator and every string, name and comment in it is closed. Whether it is
 * a condition is for SQLite's parser to say.
 */
function condition(text: string): string {
  let depth = 0
  for (const t of lexSqlite(text)) {
    if (
      t.unterminated === true ||
      (t.kind === 'blockComment' && !(t.text.length >= 4 && t.text.endsWith('*/')))
    )
      throw new SqliteEngineError('syntax', 'The raw filter has an unclosed string, name or comment')
    if (t.kind !== 'punctuation') continue
    if (t.text === '(') depth++
    else if (t.text === ')') depth--
    if (depth < 0 || t.text === ';')
      throw new SqliteEngineError('syntax', 'The raw filter is not one condition')
  }
  if (depth !== 0) throw new SqliteEngineError('syntax', 'The raw filter has an unclosed parenthesis')
  return text
}

/**
 * A filter tree as a condition. A value is bound as it is given (values.ts) and compared by
 * SQLite's own rules: against a column with a numeric affinity, text that is a number is one.
 */
export function compileSqliteFilter(
  filter: Filter | null,
  columns: ReadonlyMap<string, FilterColumn>,
  params: SqliteParams,
  rawAllowed: boolean,
): string {
  if (filter === null) return '1 = 1'
  const sub = (f: Filter) => compileSqliteFilter(f, columns, params, rawAllowed)
  if (isFilterAnd(filter)) return filter.and.length === 0 ? '1 = 1' : `(${filter.and.map(sub).join(' AND ')})`
  if (isFilterOr(filter)) return filter.or.length === 0 ? '1 = 0' : `(${filter.or.map(sub).join(' OR ')})`
  if (isFilterNot(filter)) return `NOT (${sub(filter.not)})`
  if (isFilterText(filter)) {
    // the value as text, whatever it is stored as; lower() folds the ASCII letters
    const needle = params.add(filter.text)
    const tests = filter.fields.map((field) => {
      const [name, ...rest] = field
      const col = name === undefined ? undefined : columns.get(name)
      if (col === undefined || rest.length > 0)
        throw new SqliteEngineError('not-found', `There is no field ${JSON.stringify(field)}`)
      return `instr(lower(CAST(${quoteSqliteName(col.name)} AS TEXT)), lower(${needle})) > 0`
    })
    return `(${tests.join(' OR ')})`
  }
  if (isFilterRaw(filter)) {
    if (!rawAllowed) throw new SqliteEngineError('permission', 'A raw filter is not allowed')
    if (filter.raw.language !== SQLITE_SQL)
      throw new SqliteEngineError('syntax', "A raw filter must be SQLite's SQL")
    if (filter.raw.text.trim() === '') throw new SqliteEngineError('syntax', 'The raw filter is empty')
    return `(${condition(filter.raw.text)}\n)`
  }
  const [name, ...rest] = filter.field
  const col = name === undefined ? undefined : columns.get(name)
  if (col === undefined || rest.length > 0)
    throw new SqliteEngineError('not-found', `There is no field ${JSON.stringify(filter.field)}`)
  if (!col.spec.operators.some((x) => x.op === filter.op))
    throw new SqliteEngineError(
      'syntax',
      `The operator "${filter.op}" is not one of ${col.declared || 'a column without a type'}`,
    )
  const c = quoteSqliteName(col.name)
  const bind = (cell: Cell) => params.add(bindOf(cell, col.spec))
  const one = () => {
    if (filter.value === undefined) throw new SqliteEngineError('syntax', `"${filter.op}" takes a value`)
    return bind(filter.value)
  }
  const list = (min: number) => {
    const values = filter.values ?? []
    if (values.length < min)
      throw new SqliteEngineError('syntax', `"${filter.op}" takes ${min} or more values`)
    return values.map(bind)
  }
  const pattern = (before: string, after: string) => {
    if (filter.value === undefined || typeof filter.value !== 'string')
      throw new SqliteEngineError('syntax', `"${filter.op}" takes text`)
    return `${params.add(`${before}${escapeSqliteLike(filter.value)}${after}`)} ESCAPE '\\'`
  }
  switch (filter.op) {
    case 'isNull':
      return `${c} IS NULL`
    case 'isNotNull':
      return `${c} IS NOT NULL`
    case 'eq':
      return `${c} = ${one()}`
    case 'ne':
      return `${c} <> ${one()}`
    case 'lt':
      return `${c} < ${one()}`
    case 'le':
      return `${c} <= ${one()}`
    case 'gt':
      return `${c} > ${one()}`
    case 'ge':
      return `${c} >= ${one()}`
    case 'in':
      return `${c} IN (${list(1).join(', ')})`
    case 'notIn':
      return `${c} NOT IN (${list(1).join(', ')})`
    case 'between': {
      const [a, b] = list(2)
      return `${c} BETWEEN ${a} AND ${b}`
    }
    case 'notBetween': {
      const [a, b] = list(2)
      return `${c} NOT BETWEEN ${a} AND ${b}`
    }
    case 'like':
      return `${c} LIKE ${one()}`
    case 'notLike':
      return `${c} NOT LIKE ${one()}`
    case 'contains':
      return `${c} LIKE ${pattern('%', '%')}`
    case 'startsWith':
      return `${c} LIKE ${pattern('', '%')}`
    case 'endsWith':
      return `${c} LIKE ${pattern('%', '')}`
    default:
      throw new SqliteEngineError('syntax', `Unknown operator "${filter.op}"`)
  }
}
