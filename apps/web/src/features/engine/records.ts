import type {
  Cell,
  Change,
  EngineError,
  FieldValue,
  Filter,
  InsertFormField,
  TypeInfo,
} from '@bettermyadmin/engine-api'
import { OWN_KIND, cellOfKind } from '../../lib/engine/grid.ts'

/**
 * The state of a browse page and the changes of its grid as plain data
 * (docs/architecture/18-multi-engine.md#records): what the address carries (page, order, filter),
 * the filter tree built from the search rows, and the change set built from the edited cells.
 */

export type SortDir = 'asc' | 'desc'
export interface SortKey {
  field: string
  dir: SortDir
}

/** One row of the filter builder: a field, an operator of its type and the operands entered. */
export interface FilterRow {
  field: string
  op: string
  /** One text per operand; a list operator has one text with a value per line or comma. */
  values: string[]
}

export interface BrowseState {
  pos: number
  limit: number
  sort: SortKey[]
  match: 'all' | 'any'
  rows: FilterRow[]
}

export const DEFAULT_LIMIT = 25
export const LIMITS = [25, 50, 100, 250, 500] as const
/**
 * The most records one request brings (`EngineBrowseRequest.page.limit`). "Show all" asks for this
 * many; a container that holds more is paged in steps of it. In the address it is `limit=all`.
 */
export const MAX_LIMIT = 10_000

/** A number of rows per page a person typed, as far as it is one the server takes; else null. */
export function pageSizeOf(text: string): number | null {
  const n = Number(text.trim())
  return text.trim() !== '' && Number.isSafeInteger(n) && n >= 1 && n <= MAX_LIMIT ? n : null
}

/**
 * The page size a browse page starts with: the user's `MaxRows` preference where it is a size the
 * server takes, else the default.
 */
export function defaultLimitOf(maxRows: unknown): number {
  return typeof maxRows === 'number' && Number.isSafeInteger(maxRows) && maxRows >= 1 && maxRows <= MAX_LIMIT
    ? maxRows
    : DEFAULT_LIMIT
}

export const emptyBrowseState = (limit: number = DEFAULT_LIMIT): BrowseState => ({
  pos: 0,
  limit,
  sort: [],
  match: 'all',
  rows: [],
})

const isFilterRow = (v: unknown): v is FilterRow =>
  v !== null &&
  typeof v === 'object' &&
  typeof (v as FilterRow).field === 'string' &&
  typeof (v as FilterRow).op === 'string' &&
  Array.isArray((v as FilterRow).values) &&
  (v as FilterRow).values.every((x) => typeof x === 'string')

/**
 * Reads the state from a query string; anything malformed is the default. `defaultLimit` is the
 * page size of an address that names none (the user's preference).
 */
export function parseBrowseState(search: string, defaultLimit: number = DEFAULT_LIMIT): BrowseState {
  const p = new URLSearchParams(search)
  const state = emptyBrowseState(defaultLimit)
  const pos = Number(p.get('pos'))
  if (Number.isSafeInteger(pos) && pos > 0) state.pos = pos
  const limit = p.get('limit') === 'all' ? MAX_LIMIT : Number(p.get('limit'))
  if (Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_LIMIT) state.limit = limit
  for (const part of (p.get('sort') ?? '').split(',')) {
    if (part === '') continue
    const desc = part.startsWith('-')
    const field = decodeURIComponent(desc ? part.slice(1) : part)
    if (field !== '') state.sort.push({ field, dir: desc ? 'desc' : 'asc' })
  }
  if (p.get('match') === 'any') state.match = 'any'
  const filter = p.get('filter')
  if (filter !== null) {
    try {
      const rows: unknown = JSON.parse(filter)
      if (Array.isArray(rows)) state.rows = rows.filter(isFilterRow)
    } catch {
      // not a filter: none
    }
  }
  return state
}

/** The query string of a state ('' for the default one); the inverse of `parseBrowseState`. */
export function formatBrowseState(s: BrowseState, defaultLimit: number = DEFAULT_LIMIT): string {
  const p = new URLSearchParams()
  if (s.pos > 0) p.set('pos', String(s.pos))
  if (s.limit !== defaultLimit) p.set('limit', s.limit === MAX_LIMIT ? 'all' : String(s.limit))
  if (s.sort.length > 0)
    p.set('sort', s.sort.map((k) => `${k.dir === 'desc' ? '-' : ''}${encodeURIComponent(k.field)}`).join(','))
  if (s.rows.length > 0) {
    if (s.match === 'any') p.set('match', 'any')
    p.set('filter', JSON.stringify(s.rows))
  }
  const qs = p.toString()
  return qs === '' ? '' : `?${qs}`
}

/**
 * The next order after a click on a column heading: ascending, descending, then none. With `add`
 * (Shift) the column joins the order instead of replacing it.
 */
export function nextSort(sort: readonly SortKey[], field: string, add: boolean): SortKey[] {
  const at = sort.find((k) => k.field === field)
  const rest = sort.filter((k) => k.field !== field)
  const next: SortKey | null =
    at === undefined ? { field, dir: 'asc' } : at.dir === 'asc' ? { field, dir: 'desc' } : null
  if (!add) return next === null ? [] : [next]
  if (next === null) return rest
  return at === undefined ? [...sort, next] : sort.map((k) => (k.field === field ? next : k))
}

/** The values of a list operand: one per line, or separated by commas on one line. */
export function listValues(text: string): string[] {
  const parts = text.includes('\n') ? text.split('\n') : text.split(',')
  return parts.map((v) => v.trim()).filter((v) => v !== '')
}

type Operators = TypeInfo['operators']

/**
 * The filter tree of the builder's rows. A row whose operator its type does not have, or that
 * lacks an operand, is left out: the filter is what is complete. null when nothing is.
 */
export function buildFilter(
  rows: readonly FilterRow[],
  match: 'all' | 'any',
  operatorsOf: (field: string) => Operators | undefined,
): Filter | null {
  const tests: Filter[] = []
  for (const row of rows) {
    const op = operatorsOf(row.field)?.find((o) => o.op === row.op)
    if (op === undefined) continue
    const field = [row.field]
    if (op.operands === 0) tests.push({ field, op: row.op })
    else if (op.operands === 1) {
      if (row.values[0] === undefined) continue
      tests.push({ field, op: row.op, value: row.values[0] })
    } else if (op.operands === 2) {
      const [a, b] = row.values
      if (a === undefined || b === undefined || a === '' || b === '') continue
      tests.push({ field, op: row.op, values: [a, b] })
    } else {
      const values = listValues(row.values[0] ?? '')
      if (values.length === 0) continue
      tests.push({ field, op: row.op, values })
    }
  }
  if (tests.length === 0) return null
  if (tests.length === 1) return tests[0] as Filter
  return match === 'any' ? { or: tests } : { and: tests }
}

/** The cells entered for a new record, by column name; a column not in it takes its default. */
export type NewRecord = ReadonlyMap<string, Cell>

export interface PendingChanges {
  /** Edited cells by record identity, then column name. */
  updates: ReadonlyMap<string, ReadonlyMap<string, Cell>>
  inserts: readonly NewRecord[]
  deletes: readonly string[]
  /**
   * By record identity, the version each record had when it was read (`RecordData.version`: a
   * rowversion, a document's revision). An update or a delete of a record that has one is sent
   * with it, so the server refuses the change when the record is no longer that version. A record
   * left out is changed whatever its version is now.
   */
  versions?: ReadonlyMap<string, string>
}

/** Which pending thing a change of the set came from, to put its result on the right row. */
export type ChangeOrigin =
  | { kind: 'update'; id: string }
  | { kind: 'insert'; index: number }
  | { kind: 'delete'; id: string }

/** The change set of what is pending: updates, then inserts, then deletes, each with its origin. */
export function buildChanges(p: PendingChanges): { changes: Change[]; origins: ChangeOrigin[] } {
  const changes: Change[] = []
  const origins: ChangeOrigin[] = []
  for (const [id, cells] of p.updates) {
    if (cells.size === 0 || p.deletes.includes(id)) continue
    const version = p.versions?.get(id)
    changes.push({
      op: 'update',
      id,
      set: [...cells].map(([field, value]) => ({ field: [field], value })),
      ...(version !== undefined ? { version } : {}),
    })
    origins.push({ kind: 'update', id })
  }
  p.inserts.forEach((record, index) => {
    changes.push({ op: 'insert', values: [...record].map(([field, value]) => ({ field: [field], value })) })
    origins.push({ kind: 'insert', index })
  })
  for (const id of p.deletes) {
    const version = p.versions?.get(id)
    changes.push({ op: 'delete', id, ...(version !== undefined ? { version } : {}) })
    origins.push({ kind: 'delete', id })
  }
  return { changes, origins }
}

/**
 * Whether the grid collects edits until Save (`$cfg['SaveCellsAtOnce']`, which the user's
 * preferences can set) instead of saving each cell as it is committed. Anything but `true` is the
 * default: each cell is saved at once, as in the grid of a MySQL server.
 */
export const editsAreStaged = (saveCellsAtOnce: unknown): boolean => saveCellsAtOnce === true

/** The row of the grid a change came from: a record by its identity, a new row by its place. */
export const rowKeyOf = (o: ChangeOrigin): string => (o.kind === 'insert' ? `new:${o.index}` : `id:${o.id}`)

/**
 * The change set of one record's edited cells alone: what a grid that saves each cell at once
 * sends when a cell is committed. Empty when nothing of the record is pending.
 */
export function buildRecordUpdate(
  id: string,
  updates: PendingChanges['updates'],
  version?: string,
): { changes: Change[]; origins: ChangeOrigin[] } {
  const cells = updates.get(id)
  if (cells === undefined || cells.size === 0) return { changes: [], origins: [] }
  return buildChanges({
    updates: new Map([[id, cells]]),
    inserts: [],
    deletes: [],
    ...(version !== undefined ? { versions: new Map([[id, version]]) } : {}),
  })
}

/** What a grid holds of rows whose change is not stored: the edits, and what the server refused. */
export interface HeldRows {
  updates: ReadonlyMap<string, ReadonlyMap<string, Cell>>
  /** By row key (`rowKeyOf`). */
  errors: ReadonlyMap<string, EngineError>
  conflicts: { rows: ReadonlySet<string>; versioned: ReadonlySet<string>; deletes: readonly string[] }
}

/**
 * What stays of the held rows when the records were read again while cells are saved at once: an
 * edit the server refused stays on its record as long as the record is there, so one row's save
 * and the reload after it do not take another row's refused edit away. New rows (`new:` keys) are
 * not records of the page and stay. A record that is gone takes its edit, error and conflict along.
 */
export function heldAfterReload<T extends HeldRows>(held: T, ids: ReadonlySet<string>) {
  const keyStays = (key: string) => key.startsWith('new:') || (key.startsWith('id:') && ids.has(key.slice(3)))
  return {
    updates: new Map([...held.updates].filter(([id, cells]) => ids.has(id) && cells.size > 0)),
    errors: new Map([...held.errors].filter(([key]) => keyStays(key))),
    conflicts: {
      rows: new Set([...held.conflicts.rows].filter(keyStays)),
      versioned: new Set([...held.conflicts.versioned].filter(keyStays)),
      deletes: held.conflicts.deletes.filter((id) => ids.has(id)),
    },
  }
}

/** The held rows without those of the given keys: their change was stored, or given up. */
export function heldWithout(held: HeldRows, keys: ReadonlySet<string>) {
  const out = (key: string) => keys.has(key)
  return {
    updates: new Map([...held.updates].filter(([id]) => !out(`id:${id}`))),
    errors: new Map([...held.errors].filter(([key]) => !out(key))),
    conflicts: {
      rows: new Set([...held.conflicts.rows].filter((k) => !out(k))),
      versioned: new Set([...held.conflicts.versioned].filter((k) => !out(k))),
      deletes: held.conflicts.deletes.filter((id) => !out(`id:${id}`)),
    },
  }
}

/**
 * Runs tasks one after another in the order they were given, whatever each one's outcome: the
 * saves of a grid go to the server one at a time, each after the reload the one before it caused.
 */
export function serialRunner(): <T>(task: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve()
  return <T>(task: () => Promise<T>): Promise<T> => {
    const next = last.then(task, task)
    last = next.catch(() => undefined)
    return next
  }
}

/** The statements of a preview as one text, each ended, with its parameters as a comment. */
export function previewText(
  statements: readonly { text: string; params?: readonly Cell[] | undefined }[],
): string {
  return statements
    .map((s) => {
      const text = s.text.trimEnd().replace(/;$/, '')
      const params =
        s.params !== undefined && s.params.length > 0
          ? `\n-- ${s.params.map((v, i) => `$${i + 1} = ${v === null ? 'NULL' : JSON.stringify(v)}`).join(', ')}`
          : ''
      return `${text};${params}`
    })
    .join('\n')
}

/** Bytes of a base64 value as a hex dump: offset, sixteen bytes, their printable characters. */
export function hexDump(b64: string, max = 4096): string {
  let bin: string
  try {
    bin = atob(b64)
  } catch {
    return ''
  }
  const lines: string[] = []
  for (let at = 0; at < bin.length && at < max; at += 16) {
    const chunk = bin.slice(at, at + 16)
    const hex = Array.from(chunk, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join(' ')
    const text = Array.from(chunk, (c) => {
      const code = c.charCodeAt(0)
      return code >= 32 && code < 127 ? c : '.'
    }).join('')
    lines.push(`${at.toString(16).padStart(8, '0')}  ${hex.padEnd(47)}  ${text}`)
  }
  if (bin.length > max) lines.push('…')
  return lines.join('\n')
}

/** JSON text indented for reading; the text itself when it is not JSON (a cut value). */
export function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

/**
 * Whether the server refused a change because the record is not the version the change was made
 * on: the change carried a version and the answer is a conflict.
 */
export const isVersionConflict = (change: Change | undefined, error: Pick<EngineError, 'kind'>): boolean =>
  error.kind === 'conflict' &&
  change !== undefined &&
  (change.op === 'update' || change.op === 'delete') &&
  change.version !== undefined

/**
 * Whether the server refused an update or a delete because the record it addresses is no longer
 * there as it was read: an engine that addresses a record by what it was says so with the refusal
 * (`stale`; a SQLite row without a key, by its rowid and a fingerprint of its values).
 */
export const isStaleConflict = (
  change: Change | undefined,
  result: { error?: Pick<EngineError, 'kind'> | undefined; stale?: true | undefined },
): boolean =>
  result.stale === true &&
  result.error?.kind === 'conflict' &&
  change !== undefined &&
  (change.op === 'update' || change.op === 'delete')

/** What one field of the form holds: how it is filled, and the text when it is a value. */
export interface InsertEntry {
  mode: 'default' | 'null' | 'value'
  text: string
  fn: string
  /**
   * The kind the value is stored as, where the field takes more than its type's own
   * (`InsertFormField.valueKinds`; lib/engine/grid.ts `OWN_KIND`, `BYTES_KIND`, or a tag). Absent:
   * not chosen, which is the field's own kind, or bytes for a binary field that takes them.
   */
  kind?: string
}

/** The typed text of a field of the insert form is not a value of the kind chosen for it. */
export class InvalidEntryError extends Error {
  constructor(readonly field: string) {
    super(field)
    this.name = 'InvalidEntryError'
  }
}

export const initialEntry = (f: InsertFormField): InsertEntry => ({ mode: f.initial, text: '', fn: '' })

/** The field values of the form: a field left at its default is not sent at all. */
export function insertValues(
  fields: readonly InsertFormField[],
  entries: Readonly<Record<string, InsertEntry>>,
  functionsOf: (f: InsertFormField) => TypeInfo['functions'],
  /** The kind a field's value is stored as when its entry names none; absent: its own. */
  kindOf: (f: InsertFormField) => string = () => OWN_KIND,
): FieldValue[] {
  const out: FieldValue[] = []
  for (const f of fields) {
    if (!f.editable) continue
    const e = entries[f.path.join('.')]
    if (e === undefined || e.mode === 'default') continue
    if (e.mode === 'null') {
      out.push({ field: f.path, value: null })
      continue
    }
    const fn = functionsOf(f).find((x) => x.name === e.fn)
    // a function is given the typed text; a value alone is of the kind chosen for it
    const typed = fn !== undefined ? e.text : cellOfKind(e.kind ?? kindOf(f), e.text)
    if (typed === null) throw new InvalidEntryError(f.path.join('.'))
    const value: Cell = fn !== undefined && !fn.takesValue ? null : typed
    out.push({ field: f.path, value, ...(fn !== undefined ? { fn: fn.name } : {}) })
  }
  return out
}

/**
 * The insert of the form. A field the engine numbers unless asked (`identity: 'on-request'`: SQL
 * Server's IDENTITY) that was given a value makes the insert one with an explicit identity; the
 * form only lets such a field be filled after the user asked for it.
 */
export function insertChange(
  fields: readonly InsertFormField[],
  entries: Readonly<Record<string, InsertEntry>>,
  functionsOf: (f: InsertFormField) => TypeInfo['functions'],
  kindOf?: (f: InsertFormField) => string,
): Change {
  const values = insertValues(fields, entries, functionsOf, kindOf)
  const explicit = fields.some(
    (f) =>
      f.identity === 'on-request' &&
      values.some((v) => v.field.length === f.path.length && v.field.every((p, i) => p === f.path[i])),
  )
  return { op: 'insert', values, ...(explicit ? { explicitIdentity: true } : {}) }
}

/** The marks of the editor for the errors of a run: from the place the server named to the end of the word there. */
export function errorMarks(
  script: string,
  statements: readonly {
    start: number
    end: number
    error:
      | (Pick<EngineError, 'message'> & { scriptPosition: number | null; scriptLine?: number | null })
      | null
    /** `EngineStatementResult.messages`: every failure of a unit that went on after one. */
    messages?: readonly ({ kind: string } & { text?: string; scriptLine?: number | null })[] | undefined
  }[],
): { from: number; to: number; message: string }[] {
  const marks: { from: number; to: number; message: string }[] = []
  const seen = new Set<string>()
  const add = (from: number, to: number, message: string) => {
    // a unit the script repeats fails in the same place each time
    const key = `${from}:${to}:${message}`
    if (seen.has(key)) return
    seen.add(key)
    marks.push({ from, to, message })
  }
  /** The words of a line of the script (1-based); false when the script has no such line. */
  const markLine = (line: number, message: string): boolean => {
    let from = 0
    for (let n = 1; n < line && from >= 0; n++) from = script.indexOf('\n', from) + 1 || -1
    if (from < 0) return false
    const end = script.indexOf('\n', from)
    const text = script.slice(from, end < 0 ? script.length : end)
    const lead = text.length - text.trimStart().length
    const length = Math.max(1, text.trim().length)
    add(from + lead, from + lead + length, message)
    return true
  }
  for (const s of statements) {
    if (s.error === null) continue
    // a unit that says its failures in order (a T-SQL batch): each one that names a line
    let placed = false
    for (const m of s.messages ?? []) {
      if (m.kind !== 'error' || m.scriptLine == null) continue
      if (markLine(m.scriptLine, m.text ?? s.error.message)) placed = true
    }
    if (placed) continue
    const at = s.error.scriptPosition
    const line = s.error.scriptLine ?? null
    // the server named a line and no offset (a T-SQL batch): the words of that line
    if (at === null && line !== null && markLine(line, s.error.message)) continue
    if (at === null) {
      // no place named: the statement is the place
      add(s.start, Math.max(s.end, s.start + 1), s.error.message)
      continue
    }
    const word = /^[\w$]+|^\S/.exec(script.slice(at, s.end))
    add(at, at + Math.max(1, word?.[0].length ?? 1), s.error.message)
  }
  return marks
}
