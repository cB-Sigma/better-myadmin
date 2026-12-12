import type { EngineChangesResponse, EngineStatementResult } from '@bettermyadmin/contracts'
import type { Cell, ColumnMeta } from '@bettermyadmin/engine-api'
import type { ChangeOrigin } from './records.ts'

/**
 * A query result as the page holds it between requests
 * (docs/architecture/18-multi-engine.md#the-postgresql-pages-second-slice): the rows of one page of
 * it, their record tokens when the result is editable, and whether more follow.
 */
export interface ResultView {
  rows: readonly (readonly Cell[])[]
  ids: readonly (string | null)[]
  hasMore: boolean
  /** Per row, the indexes of the columns whose cell the server cut; absent where none was. */
  cut?: readonly (readonly number[] | undefined)[]
}

export const RESULT_PAGE_SIZES = [25, 50, 100, 250, 500, 1000] as const
export const RESULT_PAGE_DEFAULT = 250
/** The most rows the server answers in one request (`EngineExecuteRequest.limit`). */
export const RESULT_ALL_LIMIT = 100_000

export const viewOf = (
  s: Pick<EngineStatementResult, 'rows' | 'editable' | 'hasMore' | 'truncated'>,
): ResultView => ({
  rows: s.rows as Cell[][],
  ids: s.rows.map((_, i) => s.editable?.ids[i] ?? null),
  hasMore: s.hasMore,
  ...(s.truncated !== undefined && s.truncated.length > 0
    ? { cut: cutByRow(s.truncated, s.rows.length) }
    : {}),
})

/** `EngineStatementResult.truncated` (`[row, column]` pairs) as one list of columns per row. */
export function cutByRow(
  pairs: readonly (readonly [number, number])[],
  rows: number,
): (readonly number[] | undefined)[] {
  const out: (number[] | undefined)[] = new Array(rows).fill(undefined)
  for (const [r, c] of pairs) {
    if (!Number.isInteger(r) || r < 0 || r >= rows) continue
    const at = out[r]
    if (at === undefined) out[r] = [c]
    else if (!at.includes(c)) at.push(c)
  }
  return out
}

/** The names of the cut columns of a row, as the grid takes them (`GridRecord.truncated`). */
export function cutFields(
  view: Pick<ResultView, 'cut'>,
  row: number,
  columns: readonly Pick<ColumnMeta, 'name'>[],
): string[][] | undefined {
  const at = view.cut?.[row]
  if (at === undefined || at.length === 0) return undefined
  return at.flatMap((c) => (columns[c] !== undefined ? [[columns[c].name]] : []))
}

/**
 * A result can be asked for again page by page, or in another order, when the server ran it with
 * the request's limit (`paged`) and running it again changes nothing (`effect: 'read'`).
 */
export const canPage = (s: Pick<EngineStatementResult, 'paged' | 'effect' | 'error' | 'columns'>): boolean =>
  s.paged && s.effect === 'read' && s.error === null && s.columns !== null

/**
 * Two columns of one name cannot be told apart in an order (`orderBy` names a column of the
 * result), so such a result is not re-ordered by them.
 */
export function sortableColumns(columns: readonly Pick<ColumnMeta, 'name'>[]): Set<string> {
  const count = new Map<string, number>()
  for (const c of columns) count.set(c.name, (count.get(c.name) ?? 0) + 1)
  return new Set([...count].filter(([name, n]) => n === 1 && name !== '').map(([name]) => name))
}

/**
 * Puts what a save stored into the rows the page shows, without asking for the result again: an
 * updated record replaces the cells of its row that come from the container (by the column's
 * `source.field`; computed columns keep what they showed), a deleted one leaves. A change the
 * server refused leaves its row as it was.
 *
 * `fields` is the container's field order, for a record the server answers as a list of values.
 */
export function mergeApplied(
  view: ResultView,
  columns: readonly Pick<ColumnMeta, 'name' | 'source'>[],
  fields: readonly string[],
  response: Pick<EngineChangesResponse, 'results'>,
  origins: readonly ChangeOrigin[],
): ResultView {
  const rows = view.rows.map((r) => [...r])
  const ids = [...view.ids]
  const gone = new Set<number>()
  response.results.forEach((res, i) => {
    const origin = origins[i]
    if (origin === undefined || origin.kind === 'insert' || res.error !== undefined) return
    const at = ids.indexOf(origin.id)
    if (at === -1) return
    if (origin.kind === 'delete') {
      if (res.affected > 0) gone.add(at)
      return
    }
    const record = res.record
    if (record !== undefined) {
      const values = record.values
      const cellOf = (field: string): Cell | undefined => {
        if (Array.isArray(values)) {
          const k = fields.indexOf(field)
          return k === -1 ? undefined : (values[k] as Cell | undefined)
        }
        return Object.hasOwn(values, field) ? (values as Record<string, Cell>)[field] : undefined
      }
      const row = rows[at] as Cell[]
      columns.forEach((c, k) => {
        if (c.source === null) return
        const cell = cellOf(c.source.field)
        if (cell !== undefined) row[k] = cell
      })
    }
    // the key may have been edited: the row is addressed by its new identity from now on
    ids[at] = res.id ?? record?.id ?? null
  })
  return {
    rows: rows.filter((_, i) => !gone.has(i)),
    ids: ids.filter((_, i) => !gone.has(i)),
    hasMore: view.hasMore,
    // a cut cell is never written, so what was cut stays cut
    ...(view.cut !== undefined ? { cut: view.cut.filter((_, i) => !gone.has(i)) } : {}),
  }
}

/** A file name for an exported result: letters, digits, dot, dash and underscore only. */
export function resultFileName(base: string, ext: string, now = new Date()): string {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  const safe = base
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60)
  return `${safe === '' ? 'result' : safe}-${stamp}.${ext}`
}
