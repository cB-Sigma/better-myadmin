import type { Cell, Change, FieldValue, InsertFormField, TypeInfo } from '@bettermyadmin/engine-api'
import { OWN_KIND, kindOfCell, typedText } from '../../lib/engine/grid.ts'
import { type InsertEntry, initialEntry, insertValues } from './records.ts'

/**
 * The record form beyond a plain insert (docs/architecture/18-multi-engine.md#records): the same
 * form filled from a stored record — to change that record (Edit), or to store its values as a new
 * one (Copy) — and several of them at once for the rows ticked in the grid.
 */

/** What a form of the page starts from: the entries it shows and the cells they were made of. */
export interface FormBase {
  entries: Readonly<Record<string, InsertEntry>>
  /** By field: the stored value, whole. A field left as it was is written from here. */
  cells: ReadonlyMap<string, Cell>
}

/** The longest address the copy of ticked rows is put in; beyond it the identities are handed over in memory. */
export const COPY_URL_MAX = 1500
const HANDED = 'selection'
let handed: readonly string[] = []

/**
 * The rows "With selected: Copy" copies, from the browse page to the insert page. A few are named
 * in the address (`?copy=<id>`, or one list of them), so the page can be reloaded; many would not fit one, and
 * are handed over in memory under `?copy=selection`.
 */
export const copySelection = {
  hand(ids: readonly string[]): string {
    if (ids.length === 0) return ''
    // several identities are one parameter holding a list: the router keeps one value per name
    const p = new URLSearchParams({ copy: ids.length === 1 ? (ids[0] as string) : JSON.stringify(ids) })
    const qs = p.toString()
    if (qs.length <= COPY_URL_MAX) {
      handed = []
      return `?${qs}`
    }
    handed = [...ids]
    return `?copy=${HANDED}`
  },
  /** The identities an address names; those handed over in memory are read, not used up (a re-render reads again). */
  read(search: string): string[] {
    const ids = new URLSearchParams(search).getAll('copy').flatMap((value) => {
      if (value.startsWith('[')) {
        try {
          const list: unknown = JSON.parse(value)
          if (Array.isArray(list)) return list.filter((x): x is string => typeof x === 'string' && x !== '')
        } catch {
          // not a list: an identity that begins with a bracket
        }
      }
      return value === '' ? [] : [value]
    })
    return ids.length === 1 && ids[0] === HANDED ? [...handed] : ids
  },
}

/** The record an edit address names (`?id=<identity>`); null when it names none. */
export function editTarget(search: string): string | null {
  const id = new URLSearchParams(search).get('id')
  return id === null || id === '' ? null : id
}

/**
 * The entry a field starts with when the form is filled from a record. A value that can be typed
 * shows as its text; NULL as NULL; anything else (a list, a structure, bytes that came cut) leaves
 * the entry untouched — the form then writes the stored value itself, or nothing on an edit.
 */
export function entryOfCell(f: InsertFormField, cell: Cell): InsertEntry {
  if (cell === null) return { mode: 'null', text: '', fn: '' }
  const text = typedText(cell)
  if (text === null) return { mode: 'default', text: '', fn: '' }
  const kind = kindOfCell(cell)
  return { mode: 'value', text, fn: '', ...(kind !== OWN_KIND && f.valueKinds !== undefined ? { kind } : {}) }
}

/**
 * The base of a form filled from a record. `values` are in the order of `columns` (the container's
 * fields). For a copy, a field the engine numbers or computes starts as in an empty form, so the
 * new record gets a number of its own; for an edit every field shows what is stored.
 */
export function baseOfRecord(
  fields: readonly InsertFormField[],
  columns: readonly string[],
  values: readonly Cell[],
  purpose: 'edit' | 'copy',
): FormBase {
  const entries: Record<string, InsertEntry> = {}
  const cells = new Map<string, Cell>()
  for (const f of fields) {
    const key = f.path.join('.')
    const at = columns.indexOf(key)
    const numbered = f.identity !== null || f.generated
    if (at === -1 || !f.editable || (purpose === 'copy' && numbered)) {
      entries[key] = initialEntry(f)
      continue
    }
    const cell = values[at] ?? null
    entries[key] = entryOfCell(f, cell)
    cells.set(key, cell)
  }
  return { entries, cells }
}

export const sameEntry = (a: InsertEntry | undefined, b: InsertEntry | undefined): boolean =>
  a !== undefined &&
  b !== undefined &&
  a.mode === b.mode &&
  a.text === b.text &&
  a.fn === b.fn &&
  (a.kind ?? '') === (b.kind ?? '')

type Functions = (f: InsertFormField) => TypeInfo['functions']

/**
 * The values a form sends. Without a base: what was filled in (a plain insert). With one, a field
 * left as the base showed it is written from the stored cell (a copy keeps values no form can
 * type), and a changed field as typed.
 */
export function formValues(
  fields: readonly InsertFormField[],
  entries: Readonly<Record<string, InsertEntry>>,
  base: FormBase | null,
  functionsOf: Functions,
  kindOf?: (f: InsertFormField) => string,
): FieldValue[] {
  const typed = insertValues(fields, entries, functionsOf, kindOf)
  if (base === null) return typed
  const byKey = new Map(typed.map((v) => [v.field.join('.'), v]))
  const out: FieldValue[] = []
  for (const f of fields) {
    if (!f.editable) continue
    const key = f.path.join('.')
    if (sameEntry(entries[key], base.entries[key]) && base.cells.has(key))
      out.push({ field: f.path, value: base.cells.get(key) as Cell })
    else {
      const v = byKey.get(key)
      if (v !== undefined) out.push(v)
    }
  }
  return out
}

/** The fields an edit changes: those whose entry is no longer what the record gave it. */
export function changedValues(
  fields: readonly InsertFormField[],
  entries: Readonly<Record<string, InsertEntry>>,
  base: FormBase,
  functionsOf: Functions,
  kindOf?: (f: InsertFormField) => string,
): FieldValue[] {
  const changed = fields.filter(
    (f) => f.editable && !sameEntry(entries[f.path.join('.')], base.entries[f.path.join('.')]),
  )
  return insertValues(changed, entries, functionsOf, kindOf)
}

/** An insert of a form's values; explicit where a field the engine numbers on request was given one. */
export function insertOf(fields: readonly InsertFormField[], values: FieldValue[]): Change {
  const explicit = fields.some(
    (f) => f.identity === 'on-request' && values.some((v) => v.field.join('.') === f.path.join('.')),
  )
  return { op: 'insert', values, ...(explicit ? { explicitIdentity: true } : {}) }
}
