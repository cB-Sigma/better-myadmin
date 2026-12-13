import {
  type Cell,
  type Filter,
  cellBytes,
  isBinaryCell,
  isFilterAnd,
  isFilterNot,
  isFilterOr,
  isFilterRaw,
  isFilterText,
  isTaggedCell,
} from '@bettermyadmin/engine-api'
import { escapeLike, lexTsql, quoteName } from '@bettermyadmin/mssql-sql'
import { MSSQL_TSQL } from '../descriptor/index.ts'
import type { Param } from './conn.ts'
import { MssqlEngineError } from './errors.ts'
import { baseName, specOf } from './types.ts'

/** Parameters of a statement being built: `@p0`, `@p1`, … */
export class MssqlParams {
  readonly values: Param[] = []
  add(p: Param): string {
    this.values.push(p)
    return `@p${this.values.length - 1}`
  }
}

/** A cell as a parameter: text as text (the server converts it to the column's type), bytes as bytes. */
export function paramOf(cell: Cell): Param {
  if (cell === null) return null
  if (typeof cell === 'string') return cell
  if (isBinaryCell(cell)) return cellBytes(cell)
  if (isTaggedCell(cell)) return cell.v
  throw new MssqlEngineError('invalid-value', 'A list or a document is not a value of a SQL Server column')
}

export interface FilterColumn {
  name: string
  nativeType: string
  /** The system type under an alias type: what decides the operators. */
  baseType: string
}

/**
 * A parameter as an operand of a column: nvarchar(max) converts implicitly to every type but
 * sql_variant (error 206, "Operand type clash"), which takes it as a bounded nvarchar.
 */
export function bindAs(nativeType: string, param: string): string {
  return baseName(nativeType) === 'sql_variant' ? `CAST(${param} AS nvarchar(4000))` : param
}

/**
 * A raw filter as text that can stand inside parentheses: its own parentheses are balanced, it
 * holds no statement separator and every string, name and comment in it is closed. Whether it is
 * a condition is for the server's parser to say.
 */
function condition(text: string): string {
  let depth = 0
  for (const t of lexTsql(text)) {
    if (t.unterminated)
      throw new MssqlEngineError('syntax', 'The raw filter has an unclosed string, name or comment')
    if (t.kind !== 'punctuation') continue
    if (t.text === '(') depth++
    else if (t.text === ')') depth--
    if (depth < 0 || t.text === ';')
      throw new MssqlEngineError('syntax', 'The raw filter is not one condition')
  }
  if (depth !== 0) throw new MssqlEngineError('syntax', 'The raw filter has an unclosed parenthesis')
  return text
}

export function compileMssqlFilter(
  filter: Filter | null,
  columns: ReadonlyMap<string, FilterColumn>,
  params: MssqlParams,
  rawAllowed: boolean,
): string {
  if (filter === null) return '1 = 1'
  if (isFilterAnd(filter)) {
    return filter.and.length === 0
      ? '1 = 1'
      : `(${filter.and.map((f) => compileMssqlFilter(f, columns, params, rawAllowed)).join(' AND ')})`
  }
  if (isFilterOr(filter)) {
    return filter.or.length === 0
      ? '1 = 0'
      : `(${filter.or.map((f) => compileMssqlFilter(f, columns, params, rawAllowed)).join(' OR ')})`
  }
  if (isFilterNot(filter)) return `NOT (${compileMssqlFilter(filter.not, columns, params, rawAllowed)})`
  if (isFilterText(filter)) {
    // the value in the text form the grid shows it in, compared with the letters of both folded
    const needle = params.add(filter.text)
    const tests = filter.fields.map((field) => {
      const [name, ...rest] = field
      const col = name === undefined ? undefined : columns.get(name)
      if (col === undefined || rest.length > 0)
        throw new MssqlEngineError('not-found', `There is no field ${JSON.stringify(field)}`)
      const spec = specOf(col.baseType)
      // bytes have no text a person would type
      if (spec.rep === 'bytes') return '1 = 0'
      const text = `CONVERT(nvarchar(max), ${spec.text(quoteName(col.name))})`
      return `CHARINDEX(LOWER(CONVERT(nvarchar(max), ${needle})), LOWER(${text})) > 0`
    })
    return `(${tests.join(' OR ')})`
  }
  if (isFilterRaw(filter)) {
    if (!rawAllowed) throw new MssqlEngineError('permission', 'A raw filter is not allowed')
    if (filter.raw.language !== MSSQL_TSQL) throw new MssqlEngineError('syntax', 'A raw filter must be T-SQL')
    if (filter.raw.text.trim() === '') throw new MssqlEngineError('syntax', 'The raw filter is empty')
    return `(${condition(filter.raw.text)}\n)`
  }
  const [name, ...rest] = filter.field
  const col = name === undefined ? undefined : columns.get(name)
  if (col === undefined || rest.length > 0)
    throw new MssqlEngineError('not-found', `There is no field ${JSON.stringify(filter.field)}`)
  const spec = specOf(col.baseType)
  if (!spec.operators.some((x) => x.op === filter.op))
    throw new MssqlEngineError('syntax', `The operator "${filter.op}" is not one of ${col.nativeType}`)
  const c = quoteName(col.name)
  const one = () => {
    if (filter.value === undefined) throw new MssqlEngineError('syntax', `"${filter.op}" takes a value`)
    return bindAs(col.baseType, params.add(paramOf(filter.value)))
  }
  const list = (min: number) => {
    const values = filter.values ?? []
    if (values.length < min)
      throw new MssqlEngineError('syntax', `"${filter.op}" takes ${min} or more values`)
    return values.map((v) => bindAs(col.baseType, params.add(paramOf(v))))
  }
  const pattern = (before: string, after: string) => {
    if (filter.value === undefined || typeof filter.value !== 'string')
      throw new MssqlEngineError('syntax', `"${filter.op}" takes text`)
    return params.add(`${before}${escapeLike(filter.value)}${after}`)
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
      throw new MssqlEngineError('syntax', `Unknown operator "${filter.op}"`)
  }
}
