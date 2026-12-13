import { type Cell, isCell } from './cell.ts'
import type { NativeQuery } from './query.ts'

/**
 * The filter of a browse request (docs/architecture/18-multi-engine.md#data-port): a tree over
 * comparisons on field paths. The engine compiles it (a WHERE clause, a query document); no
 * predicate text crosses the API except `raw`, which needs the `filter.raw` capability and is
 * never produced by the grid's own controls.
 */
export type FieldPath = readonly string[]

export type Filter = FilterAnd | FilterOr | FilterNot | FilterTest | FilterText | FilterRaw
export interface FilterAnd {
  and: Filter[]
}
export interface FilterOr {
  or: Filter[]
}
export interface FilterNot {
  not: Filter
}
/**
 * `op` is one the field's type declares in the type catalogue. A bare text value is read as the
 * type the field is described with. Where the description gives no single type (provenance
 * 'inferred' with several types, or no description), bare text is text and a value of another type
 * is a tagged cell of that type.
 */
export interface FilterTest {
  field: FieldPath
  op: string
  value?: Cell
  values?: Cell[]
}
/**
 * A record matches when the text of one of the fields contains `text` (capability `filter.text`):
 * each field's value as the engine writes it as text, whatever its type, so digits typed by a
 * person find a number and a part of a name finds a text. Letters match without regard to case
 * where the engine can compare so (at least for ASCII letters); nothing in the text is a pattern
 * character. A null value matches nothing. It is what a box that looks a value up asks for (the
 * values a reference can take), where no single operator of the fields' types would do.
 */
export interface FilterText {
  text: string
  /** The fields looked in, at least one. */
  fields: FieldPath[]
}
/**
 * A condition in the engine's query language (capability `filter.raw`), typed by a person. The
 * engine puts the text inside parentheses, as it was given, where a condition goes; that it is one
 * expression is checked by the server's own parser when the statement runs, not by the engine. A
 * text that closes the parenthesis reaches no further than the statement of a login that could
 * have typed that statement in the console.
 */
export interface FilterRaw {
  raw: NativeQuery
}

export const isFilterAnd = (f: Filter): f is FilterAnd => 'and' in f
export const isFilterOr = (f: Filter): f is FilterOr => 'or' in f
export const isFilterNot = (f: Filter): f is FilterNot => 'not' in f
export const isFilterTest = (f: Filter): f is FilterTest => 'field' in f
export const isFilterText = (f: Filter): f is FilterText => 'text' in f
export const isFilterRaw = (f: Filter): f is FilterRaw => 'raw' in f

export interface Issue {
  /** Where in the value: 'and[1].not.field'. */
  path: string
  message: string
}

export function isFieldPath(value: unknown): value is FieldPath {
  return Array.isArray(value) && value.length > 0 && value.every((p) => typeof p === 'string' && p !== '')
}

export interface FilterRules {
  /** Accept `raw` nodes (the caller has checked `filter.raw`). Default false. */
  allowRaw?: boolean
  /** Deepest nesting accepted. Default 32. */
  maxDepth?: number
  /** Most nodes accepted. Default 1000. */
  maxNodes?: number
}

/** The most values one list of a filter (`in`, `notIn`) may hold. */
export const MAX_FILTER_VALUES = 10_000
/** The most fields one text condition of a filter may look in. */
export const MAX_FILTER_TEXT_FIELDS = 64

/** What is wrong with a value received as a filter; empty when it is a well-formed `Filter`. */
export function filterIssues(value: unknown, rules: FilterRules = {}): Issue[] {
  const issues: Issue[] = []
  const maxDepth = rules.maxDepth ?? 32
  const maxNodes = rules.maxNodes ?? 1000
  let nodes = 0
  const visit = (v: unknown, path: string, depth: number): void => {
    const at = path === '' ? '(filter)' : path
    if (++nodes > maxNodes) {
      if (nodes === maxNodes + 1) issues.push({ path: at, message: `more than ${maxNodes} conditions` })
      return
    }
    if (depth > maxDepth) return void issues.push({ path: at, message: `nested deeper than ${maxDepth}` })
    if (v === null || typeof v !== 'object' || Array.isArray(v)) {
      return void issues.push({ path: at, message: 'must be an object' })
    }
    const o = v as Record<string, unknown>
    const forms = ['and', 'or', 'not', 'field', 'text', 'raw'].filter((k) => k in o)
    if (forms.length !== 1) {
      return void issues.push({
        path: at,
        message: 'must be exactly one of and, or, not, a field test, a text search, raw',
      })
    }
    const form = forms[0] as string
    const sub = (k: string) => (path === '' ? k : `${path}.${k}`)
    if (form === 'and' || form === 'or') {
      const list = o[form]
      if (!Array.isArray(list)) return void issues.push({ path: sub(form), message: 'must be a list' })
      list.forEach((child, i) => visit(child, `${sub(form)}[${i}]`, depth + 1))
    } else if (form === 'not') {
      visit(o.not, sub('not'), depth + 1)
    } else if (form === 'text') {
      if (typeof o.text !== 'string' || o.text === '')
        issues.push({ path: sub('text'), message: 'must be a text that is not empty' })
      const fields = o.fields
      if (!Array.isArray(fields) || fields.length === 0 || !fields.every(isFieldPath))
        issues.push({ path: sub('fields'), message: 'must be a non-empty list of field paths' })
      else if (fields.length > MAX_FILTER_TEXT_FIELDS)
        issues.push({ path: sub('fields'), message: `must have at most ${MAX_FILTER_TEXT_FIELDS} fields` })
    } else if (form === 'raw') {
      const raw = o.raw as Partial<NativeQuery> | null
      if (rules.allowRaw !== true)
        issues.push({ path: sub('raw'), message: 'a raw filter is not allowed here' })
      else if (
        raw === null ||
        typeof raw !== 'object' ||
        typeof raw.language !== 'string' ||
        typeof raw.text !== 'string'
      ) {
        issues.push({ path: sub('raw'), message: 'must be a query with a language and a text' })
      }
    } else {
      if (!isFieldPath(o.field))
        issues.push({ path: sub('field'), message: 'must be a non-empty list of names' })
      if (typeof o.op !== 'string' || o.op === '')
        issues.push({ path: sub('op'), message: 'must name an operator' })
      if ('value' in o && 'values' in o) issues.push({ path: at, message: 'has both value and values' })
      if ('value' in o && !isCell(o.value))
        issues.push({ path: sub('value'), message: 'must be a cell value' })
      if ('values' in o && !(Array.isArray(o.values) && o.values.every(isCell))) {
        issues.push({ path: sub('values'), message: 'must be a list of cell values' })
      } else if (Array.isArray(o.values) && o.values.length > MAX_FILTER_VALUES) {
        issues.push({ path: sub('values'), message: `must have at most ${MAX_FILTER_VALUES} values` })
      }
    }
    const extra = Object.keys(o).filter((k) =>
      form === 'field'
        ? !['field', 'op', 'value', 'values'].includes(k)
        : form === 'text'
          ? !['text', 'fields'].includes(k)
          : k !== form,
    )
    if (extra.length > 0) issues.push({ path: at, message: `unexpected ${extra.join(', ')}` })
  }
  visit(value, '', 0)
  return issues
}

/**
 * The same filter in its simplest form, or null when it accepts every record:
 * nested `and`/`or` of the same kind are flattened, a group of one is replaced by its member,
 * an empty `and` (true) and its negation's negation are removed, `not not x` is `x`.
 * An empty `or` (false) is kept: it accepts nothing. The order of conditions is preserved.
 */
export function normaliseFilter(filter: Filter | null): Filter | null {
  if (filter === null) return null
  if (isFilterAnd(filter) || isFilterOr(filter)) {
    const isAnd = isFilterAnd(filter)
    const children = isAnd ? filter.and : (filter as FilterOr).or
    const out: Filter[] = []
    for (const child of children) {
      const n = normaliseFilter(child)
      if (n === null) {
        // a member that is always true: no effect in an `and`, decides an `or`
        if (isAnd) continue
        return null
      }
      if (isAnd && isFilterOr(n) && n.or.length === 0) return { or: [] }
      if (isAnd ? isFilterAnd(n) : isFilterOr(n))
        out.push(...(isAnd ? (n as FilterAnd).and : (n as FilterOr).or))
      else out.push(n)
    }
    if (out.length === 1) return out[0] as Filter
    if (isAnd) return out.length === 0 ? null : { and: out }
    return { or: out }
  }
  if (isFilterNot(filter)) {
    const inner = normaliseFilter(filter.not)
    if (inner === null) return { or: [] }
    if (isFilterNot(inner)) return inner.not
    if (isFilterOr(inner) && inner.or.length === 0) return null
    return { not: inner }
  }
  return filter
}

/** The distinct field paths a filter tests, in order of first use. */
export function filterFields(filter: Filter | null): FieldPath[] {
  const seen = new Set<string>()
  const out: FieldPath[] = []
  const visit = (f: Filter): void => {
    if (isFilterAnd(f)) f.and.forEach(visit)
    else if (isFilterOr(f)) f.or.forEach(visit)
    else if (isFilterNot(f)) visit(f.not)
    else if (isFilterTest(f) || isFilterText(f)) {
      for (const field of isFilterTest(f) ? [f.field] : f.fields) {
        const key = JSON.stringify(field)
        if (!seen.has(key)) {
          seen.add(key)
          out.push(field)
        }
      }
    }
  }
  if (filter !== null) visit(filter)
  return out
}

/** Whether a filter contains a `raw` node anywhere. */
export function filterHasRaw(filter: Filter | null): boolean {
  if (filter === null) return false
  if (isFilterAnd(filter)) return filter.and.some(filterHasRaw)
  if (isFilterOr(filter)) return filter.or.some(filterHasRaw)
  if (isFilterNot(filter)) return filterHasRaw(filter.not)
  return isFilterRaw(filter)
}

/** Whether a filter contains a text search (`FilterText`) anywhere. */
export function filterHasText(filter: Filter | null): boolean {
  if (filter === null) return false
  if (isFilterAnd(filter)) return filter.and.some(filterHasText)
  if (isFilterOr(filter)) return filter.or.some(filterHasText)
  if (isFilterNot(filter)) return filterHasText(filter.not)
  return isFilterText(filter)
}
