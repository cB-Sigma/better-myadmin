import {
  type Cell,
  type FieldPath,
  type Filter,
  isBinaryCell,
  isFilterAnd,
  isFilterNot,
  isFilterOr,
  isFilterRaw,
} from '@bettermyadmin/engine-api'
import { PG_SQL } from '../descriptor.ts'
import { likeEscape, quoteIdent } from '../quote.ts'
import { PgEngineError } from './errors.ts'
import { OPERATORS } from './types.ts'

/** The alias every generated statement gives the relation, so a column is never mistaken for a function or keyword. */
export const ROW = '_r'

/** What the compiler needs to know about a column. */
export interface FilterColumn {
  name: string
  /** The column's type, schema-qualified and quoted, without modifier: what a parameter is cast to. */
  cast: string
  /** `=` exists for the type; otherwise values are compared as text. */
  equality: boolean
  /** `<` exists for the type. */
  ordering: boolean
  /** A string type: LIKE applies to the value itself, not to its text form. */
  textual: boolean
  /** The element type of an array column, as `cast`. */
  elementCast: string | null
  bytea: boolean
}

/** Collects parameters; `add` returns the placeholder. */
export class PgParams {
  readonly values: (string | null)[] = []
  add(value: string | null): string {
    this.values.push(value)
    return `$${this.values.length}`
  }
}

const bad = (message: string) => new PgEngineError('other', message)

/** A cell as the text the server reads: text as it is, binary as bytea hex for a bytea column and as UTF-8 otherwise. */
export function paramText(cell: Cell | undefined, col: Pick<FilterColumn, 'name' | 'bytea'>): string | null {
  if (cell === null || cell === undefined) return null
  if (typeof cell === 'string') return cell
  if (isBinaryCell(cell)) {
    const buf = Buffer.from(cell.b64, 'base64')
    return col.bytea ? `\\x${buf.toString('hex')}` : buf.toString('utf8')
  }
  throw bad(`The value of "${col.name}" must be text: PostgreSQL reads arrays and records in their text form`)
}

export const columnExpr = (name: string): string => `${ROW}.${quoteIdent(name)}`

export function columnOf<C extends { name: string }>(columns: ReadonlyMap<string, C>, field: FieldPath): C {
  const col = field.length === 1 ? columns.get(field[0] as string) : undefined
  if (col === undefined) throw bad(`There is no column "${field.join('.')}"`)
  return col
}

/**
 * A filter tree as a boolean expression over the alias `_r`, with its values as parameters.
 * Every value is a text parameter cast to the column's own type, so the server's input function
 * reads it; nothing from the tree is written into the statement except quoted column names and,
 * for `raw` (allowed only with the `filter.raw` capability), the text the user typed.
 */
export function compileFilter(
  filter: Filter | null,
  columns: ReadonlyMap<string, FilterColumn>,
  params: PgParams,
  opts: { allowRaw?: boolean } = {},
): string | null {
  if (filter === null) return null
  const visit = (f: Filter, depth: number): string => {
    if (depth > 64) throw bad('The filter is nested too deeply')
    if (isFilterAnd(f))
      return f.and.length === 0 ? 'TRUE' : `(${f.and.map((c) => visit(c, depth + 1)).join(' AND ')})`
    if (isFilterOr(f))
      return f.or.length === 0 ? 'FALSE' : `(${f.or.map((c) => visit(c, depth + 1)).join(' OR ')})`
    if (isFilterNot(f)) return `(NOT ${visit(f.not, depth + 1)})`
    if (isFilterRaw(f)) {
      if (opts.allowRaw !== true) throw bad('A raw filter is not allowed here')
      if (f.raw.language !== PG_SQL) throw bad(`A raw filter must be "${PG_SQL}"`)
      if ((f.raw.params?.length ?? 0) > 0) throw bad('A raw filter cannot have parameters')
      if (f.raw.text.trim() === '') throw bad('A raw filter cannot be empty')
      // the line break ends a trailing "--" comment before the parenthesis closes
      return `(${f.raw.text}\n)`
    }
    return test(f.field, f.op, f.value, f.values)
  }

  const test = (
    field: FieldPath,
    op: string,
    value: Cell | undefined,
    values: Cell[] | undefined,
  ): string => {
    const col = columnOf(columns, field)
    const def = OPERATORS.get(op)
    if (def === undefined) throw bad(`Unknown filter operator "${op}"`)
    const x = columnExpr(col.name)
    const asText = `${x}::pg_catalog.text`
    const one = (): string => {
      const text = paramText(value, col)
      if (text === null) throw bad(`"${op}" on "${col.name}" needs a value`)
      return text
    }
    const typed = (text: string) => `${params.add(text)}::${col.cast}`
    /** The column and a value, compared in the column's type when it has the operator and as text otherwise. */
    const pair = (text: string, ok: boolean): [string, string] =>
      ok ? [x, typed(text)] : [asText, `${params.add(text)}::pg_catalog.text`]
    const list = (): string[] => {
      if (values === undefined || values.length === 0)
        throw bad(`"${op}" on "${col.name}" needs a list of values`)
      return values.map((v) => {
        const text = paramText(v, col)
        if (text === null) throw bad(`"${op}" on "${col.name}" cannot contain NULL: use IS NULL`)
        return text
      })
    }
    const needOrder = () => {
      if (!col.ordering) throw bad(`"${col.name}" has a type without an ordering: "${op}" does not apply`)
    }
    const pattern = (sql: string, text: string) => `${col.textual ? x : asText} ${sql} ${params.add(text)}`
    switch (op) {
      case 'isNull':
        return `${x} IS NULL`
      case 'isNotNull':
        return `${x} IS NOT NULL`
      case 'isTrue':
        return `${x} IS TRUE`
      case 'isFalse':
        return `${x} IS FALSE`
      case 'eq':
      case 'ne': {
        const [l, r] = pair(one(), col.equality)
        return `${l} ${op === 'eq' ? '=' : '<>'} ${r}`
      }
      case 'in':
      case 'notIn': {
        const items = list().map((v) => pair(v, col.equality))
        return `${(items[0] as [string, string])[0]} ${op === 'in' ? 'IN' : 'NOT IN'} (${items.map((i) => i[1]).join(', ')})`
      }
      case 'lt':
      case 'le':
      case 'gt':
      case 'ge':
        needOrder()
        return `${x} ${{ lt: '<', le: '<=', gt: '>', ge: '>=' }[op]} ${typed(one())}`
      case 'between':
      case 'notBetween': {
        needOrder()
        if (values === undefined || values.length !== 2)
          throw bad(`"${op}" on "${col.name}" needs two values`)
        const [lo, hi] = list() as [string, string]
        return `${x} ${op === 'between' ? 'BETWEEN' : 'NOT BETWEEN'} ${typed(lo)} AND ${typed(hi)}`
      }
      case 'like':
        return pattern('LIKE', one())
      case 'notLike':
        return pattern('NOT LIKE', one())
      case 'ilike':
        return pattern('ILIKE', one())
      case 'notIlike':
        return pattern('NOT ILIKE', one())
      // the three below match the typed text literally and without regard to case
      case 'contains':
        return pattern('ILIKE', `%${likeEscape(one())}%`)
      case 'startsWith':
        return pattern('ILIKE', `${likeEscape(one())}%`)
      case 'endsWith':
        return pattern('ILIKE', `%${likeEscape(one())}`)
      case 'regex':
        return pattern('~', one())
      case 'iregex':
        return pattern('~*', one())
      case 'arrayContains':
      case 'arrayOverlaps':
      case 'anyEq':
        if (col.elementCast === null) throw bad(`"${op}" applies to array columns; "${col.name}" is not one`)
        if (op === 'anyEq') return `${params.add(one())}::${col.elementCast} = ANY (${x})`
        return `${x} ${op === 'arrayContains' ? '@>' : '&&'} ${typed(one())}`
      case 'jsonContains':
        return `${x}::pg_catalog.jsonb @> ${params.add(one())}::pg_catalog.jsonb`
      case 'hasKey':
        return `${x}::pg_catalog.jsonb ? ${params.add(one())}::pg_catalog.text`
      default:
        throw bad(`Unknown filter operator "${op}"`)
    }
  }
  return visit(filter, 0)
}

/** `ORDER BY` items for a sort; a column whose type has no ordering is sorted by its text. */
export function compileSort(
  sort: readonly { field: FieldPath; dir: 'asc' | 'desc' }[],
  columns: ReadonlyMap<string, FilterColumn>,
): string[] {
  return sort.map(({ field, dir }) => {
    const col = columnOf(columns, field)
    if (dir !== 'asc' && dir !== 'desc') throw bad('A sort direction is asc or desc')
    return `${columnExpr(col.name)}${col.ordering ? '' : '::pg_catalog.text'} ${dir === 'asc' ? 'ASC' : 'DESC'}`
  })
}
