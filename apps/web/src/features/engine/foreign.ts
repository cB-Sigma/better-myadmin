import type {
  Cell,
  ColumnMeta,
  ContainerDescription,
  FieldPath,
  Filter,
  ObjectRef,
  RelationDescription,
} from '@bettermyadmin/engine-api'
import { isTaggedCell, refKey } from '@bettermyadmin/engine-api'
import { refHref } from '../../lib/engine/ref.ts'
import { type FilterRow, emptyBrowseState, formatBrowseState } from './records.ts'

/**
 * References between record containers in the data pages
 * (docs/architecture/18-multi-engine.md#references-in-the-data-pages): a value of a referencing
 * field links to the record it names, and a form offers the records a reference can name. All of
 * it is read from `ContainerDescription.relations` — the fields of a reference, each beside the
 * field of the target it pairs with, and the whole address of the target — so a reference of
 * several fields and one that leaves its schema work like any other, on every engine.
 */

const name = (p: FieldPath): string => p.join('.')

/** The references a field takes part in, the ones of fewest fields first. */
export function relationsOfField(
  relations: readonly RelationDescription[],
  field: string,
): RelationDescription[] {
  return relations
    .filter((r) => r.fields.length > 0 && r.fields.length === r.targetFields.length)
    .filter((r) => r.fields.some((f) => name(f) === field))
    .sort((a, b) => a.fields.length - b.fields.length)
}

/** A cell as the text a filter compares with; null when it has none (NULL, bytes, a structure). */
export function referenceText(cell: Cell | undefined): string | null {
  if (cell === undefined || cell === null) return null
  if (typeof cell === 'string') return cell
  if (isTaggedCell(cell)) return cell.v
  return null
}

/**
 * The page address of a record container: a reference names its target by its own kind (a
 * partitioned table, a foreign table), the pages of a container are under one word.
 */
export function containerHref(target: ObjectRef): string {
  const leaf = target.path.at(-1)
  if (leaf === undefined) return refHref(target)
  return refHref({
    server: target.server,
    path: [...target.path.slice(0, -1), { kind: 'table', name: leaf.name }],
  })
}

/**
 * The filter rows that find the record a reference names: equality on each field of the target
 * with the value of the field it pairs with. null when a value is missing or NULL (a reference
 * with a NULL part names no record).
 */
export function foreignRows(
  relation: RelationDescription,
  cellOf: (field: string) => Cell | undefined,
): FilterRow[] | null {
  const rows: FilterRow[] = []
  for (let i = 0; i < relation.fields.length; i++) {
    const text = referenceText(cellOf(name(relation.fields[i] as FieldPath)))
    if (text === null) return null
    rows.push({ field: name(relation.targetFields[i] as FieldPath), op: 'eq', values: [text] })
  }
  return rows.length === 0 ? null : rows
}

/** The address of the Browse page of the target, filtered to the record the values name. */
export function foreignHref(
  relation: RelationDescription,
  cellOf: (field: string) => Cell | undefined,
): string | null {
  const rows = foreignRows(relation, cellOf)
  if (rows === null) return null
  return `${containerHref(relation.target)}/browse${formatBrowseState({ ...emptyBrowseState(), rows })}`
}

/** One column of a grid that holds a part of a reference, with where its other parts are. */
export interface ColumnReference {
  relation: RelationDescription
  /** By field of the reference: the index of the grid column that holds it. */
  columnOf: ReadonlyMap<string, number>
}

/**
 * For each column of a grid, the reference its values are part of; null where there is none or
 * where the grid lacks another field of it. The columns say where each value comes from
 * (`ColumnMeta.source`), so this holds for a table's own page and for the result of a query alike:
 * a renamed column still links, a computed one never does.
 */
export function columnReferences(
  columns: readonly ColumnMeta[],
  relationsOf: (container: ObjectRef) => readonly RelationDescription[] | undefined,
): (ColumnReference | null)[] {
  // by container and field: the first column that shows it
  const at = new Map<string, number>()
  columns.forEach((c, i) => {
    if (c.source === null || c.source.path !== undefined) return
    const key = `${refKey(c.source.container)}\u0000${c.source.field}`
    if (!at.has(key)) at.set(key, i)
  })
  return columns.map((c) => {
    if (c.source === null || c.source.path !== undefined) return null
    const container = c.source.container
    for (const relation of relationsOfField(relationsOf(container) ?? [], c.source.field)) {
      const columnOf = new Map<string, number>()
      for (const f of relation.fields) {
        const i = at.get(`${refKey(container)}\u0000${name(f)}`)
        if (i === undefined) break
        columnOf.set(name(f), i)
      }
      if (columnOf.size === relation.fields.length) return { relation, columnOf }
    }
    return null
  })
}

/** The link of one cell: where the record its row's reference names is shown. */
export function referenceHref(reference: ColumnReference, values: readonly Cell[]): string | null {
  return foreignHref(reference.relation, (field) => {
    const i = reference.columnOf.get(field)
    return i === undefined ? undefined : (values[i] ?? null)
  })
}

/** How many columns the picker of a reference shows of its target. */
export const PICKER_COLUMNS = 8

/**
 * The fields of the target the picker shows: the referenced ones first, then the target's others in
 * their order, texts before the rest (a name tells a person more than a number does).
 */
export function pickerFields(
  target: Pick<ContainerDescription, 'fields'>,
  relation: RelationDescription,
  max: number = PICKER_COLUMNS,
): string[] {
  const keys = relation.targetFields.map(name)
  const others = target.fields.filter((f) => f.path.length === 1 && !keys.includes(name(f.path)))
  const texts = others.filter((f) => f.rep === 'text').map((f) => name(f.path))
  const rest = others.filter((f) => f.rep !== 'text' && f.rep !== 'bytes').map((f) => name(f.path))
  return [...new Set([...keys, ...texts, ...rest])].slice(0, Math.max(max, keys.length))
}

/** The filter of what was typed in the picker's box; null: everything. */
export function pickerFilter(text: string, fields: readonly string[]): Filter | null {
  const wanted = text.trim()
  if (wanted === '' || fields.length === 0) return null
  return { text: wanted, fields: fields.map((f) => [f]) }
}

/**
 * What picking a record of the target puts in the form: for each field of the reference, the value
 * of the field of the target it pairs with. null when the record lacks one of them.
 */
export function pickedValues(
  relation: RelationDescription,
  columns: readonly string[],
  values: readonly Cell[],
): Map<string, Cell> | null {
  const out = new Map<string, Cell>()
  for (let i = 0; i < relation.fields.length; i++) {
    const at = columns.indexOf(name(relation.targetFields[i] as FieldPath))
    if (at === -1) return null
    out.set(name(relation.fields[i] as FieldPath), values[at] ?? null)
  }
  return out
}
