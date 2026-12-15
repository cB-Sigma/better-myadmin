import type { EngineMessage, EngineResultSet } from '@bettermyadmin/contracts'
import type { Cell, ColumnMeta, EngineError, ResultItem } from '@bettermyadmin/engine-api'

/**
 * What one unit of a script sent back, gathered from the engine's stream for the console's answer.
 *
 * Two ways of reading the stream. An engine whose unit is one statement keeps the last result and
 * the notices, as the console always did. An engine that declares `query.messages` (a T-SQL batch)
 * keeps every result in order and a list of messages in the order the server sent them: row
 * counts, what the script printed, each failure, and where each result came between them.
 */

/** Where a result stops being read into the answer: what its cells weigh together. */
export const RESULT_BYTES = 32 * 1024 * 1024

/** The most results of one unit the answer carries; the rest are counted (`resultsDropped`). */
export const MAX_RESULTS = 100

/** What a cell weighs in the answer: characters of text, bytes of binary data, the JSON of anything else. */
export function cellSize(cell: Cell): number {
  if (cell === null) return 0
  if (typeof cell === 'string') return cell.length
  if ('b64' in cell) return cell.bytes
  if ('t' in cell) return cell.v.length
  return JSON.stringify(cell).length
}

/** The beginning of a cell. A structured value becomes the beginning of its JSON text. */
export function cutCell(cell: Cell, max: number): Cell {
  if (cell === null) return cell
  if (typeof cell === 'string') return cell.slice(0, max)
  if ('b64' in cell) {
    const bytes = Math.floor(max / 3) * 3
    return { b64: cell.b64.slice(0, (bytes / 3) * 4), bytes: cell.bytes }
  }
  if ('t' in cell) return { t: cell.t, v: cell.v.slice(0, max) }
  return JSON.stringify(cell).slice(0, max)
}

/** Rows with their long cells cut, and which were: `[row, column]`. */
export function cutRows(rows: Cell[][], max: number): { rows: Cell[][]; truncated: Array<[number, number]> } {
  const truncated: Array<[number, number]> = []
  const out = rows.map((row, r) =>
    row.some((cell) => cellSize(cell) > max)
      ? row.map((cell, n) => {
          if (cellSize(cell) <= max) return cell
          truncated.push([r, n])
          return cutCell(cell, max)
        })
      : row,
  )
  return { rows: out, truncated }
}

interface Open {
  columns: ColumnMeta[]
  rows: Cell[][]
  /** Rows the server sent beyond the limit, or beyond what the answer may weigh. */
  more: boolean
}

export interface Collected {
  /** The last result (the only one of most statements); null when the unit returned no rows. */
  columns: ColumnMeta[] | null
  /** Its rows, whole: the caller reads identities from them before cutting. One more than `limit` is never kept. */
  rows: Cell[][]
  hasMore: boolean
  documents: Record<string, Cell>[] | null
  affected: number | null
  /** The identity the engine reports for the row a statement inserted; null where it reports none. */
  insertId: string | null
  message: string | null
  ms: number
  error: EngineError | null
  notices: { level: 'info' | 'warning'; message: string; code?: string }[]
  /** With `ordered`: the results before the last, cut and ready for the answer. */
  earlier: EngineResultSet[]
  /** With `ordered`: results beyond `MAX_RESULTS`, which the answer does not carry. */
  dropped: number
  /** With `ordered`: what the server said, in its order. `line` is within the unit that ran. */
  messages: EngineMessage[]
}

export interface CollectOptions {
  /** Rows shown of each result. */
  limit: number
  /** The most a cell holds (`EngineExecuteRequest.truncate`). */
  truncate: number
  /** Keep every result and the messages in order (capability `query.messages`). */
  ordered: boolean
}

export class ResultCollector {
  readonly #o: CollectOptions
  #open: Open | null = null
  /** Whether the open result is one the answer carries. */
  #kept = true
  #documents: Record<string, Cell>[] | null = null
  #affected: number | null = null
  #insertId: string | null = null
  #message: string | null = null
  #ms = 0
  #error: EngineError | null = null
  #weight = 0
  readonly #notices: Collected['notices'] = []
  readonly #earlier: EngineResultSet[] = []
  #dropped = 0
  readonly #messages: EngineMessage[] = []
  /** Results begun so far, kept or not. */
  #results = 0
  /** The open result has been named in the messages. */
  #named = true

  constructor(options: CollectOptions) {
    this.#o = options
  }

  add(item: ResultItem): void {
    const o = this.#o
    if (item.kind === 'columns') {
      if (o.ordered) {
        this.#close()
        this.#results++
        this.#kept = this.#results <= MAX_RESULTS
        if (!this.#kept) this.#dropped++
        else if (this.#open !== null) this.#earlier.push(this.#set(this.#open))
        // the answer as a whole has a weight: results after a heavy one are short
        if (this.#kept) this.#open = { columns: item.columns, rows: [], more: false }
        this.#named = false
      } else {
        // a statement with several results (a rule that adds commands): the last one is shown
        this.#open = { columns: item.columns, rows: [], more: false }
        this.#weight = 0
      }
      this.#documents = null
    } else if (item.kind === 'rows') {
      const open = this.#open
      if (open === null || !this.#kept) return
      for (const row of item.rows) {
        if (open.more) break
        if (open.rows.length >= o.limit) {
          open.more = true
          break
        }
        for (const cell of row) this.#weight += Math.min(cellSize(cell), o.truncate)
        // the first row is always shown, whatever it weighs
        if (this.#weight > RESULT_BYTES && open.rows.length > 0) open.more = true
        else open.rows.push(row)
      }
    } else if (item.kind === 'documents') {
      this.#documents ??= []
      for (const doc of item.documents) if (this.#documents.length <= o.limit) this.#documents.push(doc)
    } else if (item.kind === 'done') {
      this.#affected = item.affected
      this.#insertId = item.insertId
      this.#message = item.message
      this.#ms = item.ms
      if (o.ordered) {
        if (!this.#named) this.#close()
        else if (item.affected !== null) this.#messages.push({ kind: 'affected', rows: item.affected })
        if (item.message !== null) this.#messages.push({ kind: 'info', text: item.message })
      }
    } else if (item.kind === 'notice') {
      if (o.ordered) {
        this.#close()
        const said = {
          text: item.message,
          ...(item.code !== undefined ? { code: item.code } : {}),
          ...(item.label !== undefined ? { label: item.label } : {}),
        }
        this.#messages.push(
          item.level === 'error'
            ? { kind: 'error', ...said, line: item.line ?? null }
            : { kind: item.level, ...said },
        )
      }
      // a failure said in its place is the unit's error or comes with it: not a notice of the old list
      if (item.level !== 'error') {
        this.#notices.push({
          level: item.level,
          message: item.message,
          ...(item.code ? { code: item.code } : {}),
        })
      }
    } else if (item.kind === 'error') {
      this.#error = item.error
    }
  }

  /** Names the open result in the messages, once it has ended or something else is said. */
  #close(): void {
    if (this.#named) return
    this.#named = true
    const open = this.#open
    if (!this.#kept || open === null) return
    this.#messages.push({
      kind: 'result',
      set: this.#results - 1,
      rows: open.rows.length,
      hasMore: open.more,
    })
  }

  #set(open: Open): EngineResultSet {
    const cut = cutRows(open.rows, this.#o.truncate)
    return {
      columns: open.columns,
      rows: cut.rows,
      hasMore: open.more,
      ...(cut.truncated.length > 0 ? { truncated: cut.truncated } : {}),
    }
  }

  /** `elapsed`: what the unit took when the engine did not say (it failed). */
  finish(elapsed: number): Collected {
    this.#close()
    const error = this.#error
    if (error !== null && this.#o.ordered) {
      // the unit's error was usually said in its place already
      const said = this.#messages.some(
        (m) => m.kind === 'error' && m.text === error.message && (m.code ?? null) === error.code,
      )
      if (!said) {
        this.#messages.push({
          kind: 'error',
          text: error.message,
          ...(error.code !== null ? { code: error.code } : {}),
          line: error.line,
        })
      }
    }
    const open = this.#open
    const limit = this.#o.limit
    const documents = this.#documents
    return {
      columns: open?.columns ?? null,
      rows: open?.rows ?? [],
      hasMore: (open?.more ?? false) || (documents !== null && documents.length > limit),
      documents: documents === null ? null : documents.slice(0, limit),
      affected: this.#affected,
      insertId: this.#insertId,
      message: this.#message,
      ms: error !== null ? elapsed : this.#ms,
      error,
      notices: this.#notices,
      earlier: this.#earlier,
      dropped: this.#dropped,
      messages: this.#messages,
    }
  }
}

/**
 * Whether a line the server named in the text that was sent is the same line of the text as
 * written: true when the two agree up to the end of that line (a row limit is added after the
 * query's last word, on a line of its own).
 */
export function sameLines(written: string, sent: string, line: number): boolean {
  if (written === sent) return true
  let end = -1
  for (let n = 0; n < line && end < written.length; n++) {
    const next = written.indexOf('\n', end + 1)
    end = next < 0 ? written.length : next
  }
  return sent.startsWith(written.slice(0, end).replace(/[\s;]+$/, ''))
}
