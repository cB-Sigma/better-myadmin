import {
  type Cell,
  type FieldPath,
  type Filter,
  isFilterAnd,
  isFilterNot,
  isFilterOr,
  isFilterRaw,
  isFilterText,
} from '@bettermyadmin/engine-api'
import { backquote } from '@bettermyadmin/sql-gen'
import { type Context, Lexer, TokenType } from '@bettermyadmin/sql-lexer'
import { MYSQL_SQL } from '../descriptor/index.ts'
import { MysqlEngineError } from './engine-error.ts'
import { MYSQL_OPERATORS, type MysqlTypeDesc, mysqlLiteral, operatorsOf } from './types.ts'

/** What the compiler needs to know about a column. */
export interface MysqlFilterColumn {
  name: string
  type: MysqlTypeDesc
}

export interface MysqlFilterOptions {
  /** Writes a string literal with the session's escaping rules. */
  quote: (text: string) => string
  /** Accept `raw` nodes (the caller has checked `filter.raw`). Default false. */
  allowRaw?: boolean
  /** The parser context of the session, for reading the text of a raw filter. */
  context?: Context
  /** The session's sql_mode has NO_BACKSLASH_ESCAPES: a backslash in a raw filter is text. */
  noBackslashEscapes?: boolean
}

const bad = (message: string) => new MysqlEngineError('other', message)

/** A column as it is written in a generated statement. '*' is a name like any other here. */
export const columnSql = (name: string): string => (name === '*' ? '`*`' : backquote(name))

export function mysqlColumnOf<C extends { name: string }>(
  columns: ReadonlyMap<string, C>,
  field: FieldPath,
): C {
  const col = field.length === 1 ? columns.get(field[0] as string) : undefined
  if (col === undefined) throw bad(`There is no column "${field.join('.')}"`)
  return col
}

/**
 * `%`, `_` and the escape character itself, for a LIKE pattern that matches the text literally. The
 * escape character is named in the statement: the default one, the backslash, is none under
 * NO_BACKSLASH_ESCAPES.
 */
const likeEscape = (text: string): string => text.replace(/[|%_]/g, (c) => `|${c}`)
const LITERALLY = " ESCAPE '|'"

/**
 * The text of a raw filter, checked to be one expression: no statement delimiter, no unclosed
 * string or comment, parentheses in balance. The user may run any statement anyway; the check keeps
 * the statement the filter is part of whole.
 */
function checkedRaw(text: string, context: Context | undefined, noBackslashEscapes: boolean): string {
  // The lexer reads a backslash as an escape whatever the sql_mode. Where the server does not, a
  // string ends at a quote the lexer would read past: the text is read with its backslashes as
  // the ordinary characters they are there.
  const read = noBackslashEscapes ? text.replace(/\\/g, 'x') : text
  const lexer = new Lexer(read, context === undefined ? {} : { context })
  if (lexer.errors.length > 0) throw bad('A raw filter has an unclosed string, comment or quoted name')
  let depth = 0
  for (const t of lexer.list.tokens) {
    if (t.type === TokenType.Delimiter && t.token !== '') {
      throw bad('A raw filter is one condition: it cannot contain a statement delimiter')
    }
    if (t.type === TokenType.Comment && t.token.startsWith('/*') && !t.token.endsWith('*/')) {
      throw bad('A raw filter has an unclosed comment')
    }
    if (t.type !== TokenType.Operator) continue
    if (t.token === '(') depth++
    else if (t.token === ')' && --depth < 0) throw bad('A raw filter closes a parenthesis it did not open')
  }
  if (depth !== 0) throw bad('A raw filter leaves a parenthesis open')
  return text
}

/**
 * A filter tree as a condition, complete as text: column names are quoted, values are literals of
 * the column's type (`mysqlLiteral`). Nothing else from the tree reaches the statement, except the
 * text of a `raw` node (capability `filter.raw`).
 */
export function compileMysqlFilter(
  filter: Filter | null,
  columns: ReadonlyMap<string, MysqlFilterColumn>,
  opts: MysqlFilterOptions,
): string | null {
  if (filter === null) return null
  const visit = (f: Filter, depth: number): string => {
    if (depth > 64) throw bad('The filter is nested too deeply')
    if (isFilterAnd(f))
      return f.and.length === 0 ? 'TRUE' : `(${f.and.map((c) => visit(c, depth + 1)).join(' AND ')})`
    if (isFilterOr(f))
      return f.or.length === 0 ? 'FALSE' : `(${f.or.map((c) => visit(c, depth + 1)).join(' OR ')})`
    if (isFilterNot(f)) return `(NOT ${visit(f.not, depth + 1)})`
    if (isFilterText(f)) {
      // the value as text in one character set, letters folded on both sides, the text taken literally
      const pattern = `LOWER(${opts.quote(`%${likeEscape(f.text)}%`)})${LITERALLY}`
      const tests = f.fields.map(
        (field) =>
          `LOWER(CONVERT(${columnSql(mysqlColumnOf(columns, field).name)} USING utf8mb4)) LIKE ${pattern}`,
      )
      return `(${tests.join(' OR ')})`
    }
    if (isFilterRaw(f)) {
      if (opts.allowRaw !== true) throw bad('A raw filter is not allowed here')
      if (f.raw.language !== MYSQL_SQL) throw bad(`A raw filter must be "${MYSQL_SQL}"`)
      if (f.raw.params !== undefined && f.raw.params.length > 0) {
        throw bad('A raw filter of MySQL is text: it takes no parameters')
      }
      if (f.raw.text.trim() === '') throw bad('A raw filter cannot be empty')
      // the line break ends a trailing "--" or "#" comment before the parenthesis closes
      return `(${checkedRaw(f.raw.text, opts.context, opts.noBackslashEscapes === true)}\n)`
    }
    return test(f.field, f.op, f.value, f.values)
  }

  const test = (
    field: FieldPath,
    op: string,
    value: Cell | undefined,
    values: Cell[] | undefined,
  ): string => {
    const col = mysqlColumnOf(columns, field)
    if (!MYSQL_OPERATORS.has(op)) throw bad(`Unknown filter operator "${op}"`)
    if (!operatorsOf(col.type).some((x) => x.op === op)) {
      throw bad(`"${op}" does not apply to "${col.name}" (${col.type.nativeType})`)
    }
    const x = columnSql(col.name)
    const lit = (cell: Cell | undefined): string => {
      if (cell === null || cell === undefined) throw bad(`"${op}" on "${col.name}" needs a value`)
      return mysqlLiteral(cell, col.type, opts.quote)
    }
    /** The operand as a string literal: patterns and members are text whatever the column is. */
    const text = (): string => {
      if (typeof value !== 'string') throw bad(`"${op}" on "${col.name}" needs a text value`)
      return value
    }
    const list = (): string[] => {
      if (values === undefined || values.length === 0)
        throw bad(`"${op}" on "${col.name}" needs a list of values`)
      return values.map((v) => {
        if (v === null) throw bad(`"${op}" on "${col.name}" cannot contain NULL: use IS NULL`)
        return lit(v)
      })
    }
    switch (op) {
      case 'isNull':
        return `${x} IS NULL`
      case 'isNotNull':
        return `${x} IS NOT NULL`
      case 'eq':
        return `${x} = ${lit(value)}`
      case 'ne':
        return `${x} <> ${lit(value)}`
      case 'in':
        return `${x} IN (${list().join(', ')})`
      case 'notIn':
        return `${x} NOT IN (${list().join(', ')})`
      case 'lt':
      case 'le':
      case 'gt':
      case 'ge':
        return `${x} ${{ lt: '<', le: '<=', gt: '>', ge: '>=' }[op]} ${lit(value)}`
      case 'between':
      case 'notBetween': {
        if (values === undefined || values.length !== 2)
          throw bad(`"${op}" on "${col.name}" needs two values`)
        const [lo, hi] = list() as [string, string]
        return `${x} ${op === 'between' ? 'BETWEEN' : 'NOT BETWEEN'} ${lo} AND ${hi}`
      }
      case 'like':
        return `${x} LIKE ${opts.quote(text())}`
      case 'notLike':
        return `${x} NOT LIKE ${opts.quote(text())}`
      // the three below match the typed text literally; the column's collation decides the case
      case 'contains':
        return `${x} LIKE ${opts.quote(`%${likeEscape(text())}%`)}${LITERALLY}`
      case 'startsWith':
        return `${x} LIKE ${opts.quote(`${likeEscape(text())}%`)}${LITERALLY}`
      case 'endsWith':
        return `${x} LIKE ${opts.quote(`%${likeEscape(text())}`)}${LITERALLY}`
      case 'regex':
        return `${x} REGEXP ${opts.quote(text())}`
      case 'notRegex':
        return `${x} NOT REGEXP ${opts.quote(text())}`
      case 'hasMember':
        return `FIND_IN_SET(${opts.quote(text())}, ${x}) > 0`
      case 'jsonContains':
        return `JSON_CONTAINS(${x}, ${opts.quote(text())})`
      default:
        throw bad(`Unknown filter operator "${op}"`)
    }
  }
  return visit(filter, 0)
}

/** `ORDER BY` items for a sort. */
export function compileMysqlSort(
  sort: readonly { field: FieldPath; dir: 'asc' | 'desc' }[],
  columns: ReadonlyMap<string, MysqlFilterColumn>,
): string[] {
  return sort.map(({ field, dir }) => {
    const col = mysqlColumnOf(columns, field)
    if (dir !== 'asc' && dir !== 'desc') throw bad('A sort direction is asc or desc')
    return `${columnSql(col.name)} ${dir === 'asc' ? 'ASC' : 'DESC'}`
  })
}
