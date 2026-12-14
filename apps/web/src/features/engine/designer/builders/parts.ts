import type { Cell, DefinitionParts, DefinitionPartsSpec } from '@bettermyadmin/engine-api'

/**
 * The parts of a definition as the forms of `DefinitionBuilder.tsx` hold them. The engine says what
 * the parts of a field are (`PropertySpec.parts`), takes a definition apart into them and puts them
 * together again; a page only shows them as fields and sends them back. The words in them are the
 * engine's, listed in `DefinitionPartsSpec.choices`. A part an engine's definitions do not have (a
 * deferrable key outside PostgreSQL, a clustered one outside SQL Server) is absent from its parts,
 * and its field is not shown.
 */
export type KeyParts = {
  type: 'primary' | 'unique'
  columns: string[]
  include?: string[]
  nullsNotDistinct?: boolean
  deferrable?: string
  overlaps?: boolean
  /** Whether the rows of the table are stored in the order of the key (SQL Server). */
  clustered?: string
}
export type CheckParts = {
  type: 'check'
  expression: string
  noInherit?: boolean
  notValid?: boolean
  notEnforced?: boolean
}
export type ForeignParts = {
  type: 'foreign'
  columns: string[]
  refSchema: string
  refTable: string
  refColumns: string[]
  matchFull?: boolean
  onUpdate: string
  onDelete: string
  deferrable?: string
  notValid?: boolean
  period?: boolean
  notEnforced?: boolean
}
export type ConstraintParts = KeyParts | CheckParts | ForeignParts

export type IndexColumn = { expression: string; descending: boolean; nulls: string }
export type IndexKeyParts = { columns: IndexColumn[] }

export type RoutineArgument = { mode: string; name: string; type: string; default: string }
export type RoutineParts = {
  variety: string
  name: string
  args: RoutineArgument[]
  returns: string
  language: string
  volatility: string
  parallel: string
  leakproof: boolean
  strict: boolean
  securityDefiner: boolean
  cost: string
  other: string
  tag: string
  body: string
}

/** The parts a new definition of a variant starts with, as the engine gives them. */
export function blankOf<T>(spec: DefinitionPartsSpec, variant: string): T {
  const blank = spec.blank[variant] ?? Object.values(spec.blank)[0] ?? {}
  return structuredClone(blank) as T
}

/** The label of a choice: the page's own words where it has them, else the engine's. */
export function choicesOf(
  spec: DefinitionPartsSpec,
  field: string,
  own: (value: string) => string | null = () => null,
): { value: string; label: string }[] {
  return (spec.choices[field] ?? []).map((c) => ({ value: c.value, label: own(c.value) ?? c.label }))
}

// ── whether the parts are enough to send ───────────────────────────────────────────────────────

export function constraintFilled(p: ConstraintParts): boolean {
  switch (p.type) {
    case 'primary':
    case 'unique':
      return p.columns.length > 0
    case 'check':
      return p.expression.trim() !== ''
    case 'foreign':
      return p.columns.length > 0 && p.refTable.trim() !== '' && p.refColumns.length === p.columns.length
  }
}

export const indexKeyFilled = (p: IndexKeyParts): boolean => p.columns.some((c) => c.expression.trim() !== '')

/** A routine whose name the form's Name field gives: the engine writes it into the definition. */
export const routineFilled = (p: RoutineParts, returnsNothing: boolean): boolean =>
  p.language.trim() !== '' &&
  p.args.every((a) => a.type.trim() !== '') &&
  (returnsNothing || p.returns.trim() !== '' || p.args.some((a) => a.mode === 'out' || a.mode === 'inout'))

// ── parts as the value of a field ──────────────────────────────────────────────────────────────

/** The parts a value was made of: a form that opens again on its own value shows them as they were. */
const made = new WeakMap<object, DefinitionParts>()

const cellOf = (v: unknown): Cell => {
  if (Array.isArray(v)) return { list: v.map(cellOf) }
  if (v !== null && typeof v === 'object')
    return { map: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cellOf(x)])) }
  return v === null || v === undefined ? null : String(v)
}

/**
 * The parts as the value of their field: what a change sends in place of the text. `sent` is what
 * goes to the engine where that is not the parts as the form shows them.
 */
export function partsCell(parts: DefinitionParts, sent: DefinitionParts = parts): Cell {
  const cell = cellOf(sent)
  if (cell !== null && typeof cell === 'object') made.set(cell, parts)
  return cell
}

/** The key of an index as it is sent: a row that names a column of the table says so. */
export const indexKeySent = (p: IndexKeyParts, columns: readonly string[]): DefinitionParts => ({
  columns: p.columns.map((c) =>
    columns.includes(c.expression.trim()) ? { ...c, expression: '', column: c.expression.trim() } : c,
  ),
})

/** The parts a value holds, when it is one `partsCell` made. */
export const partsIn = <T>(value: Cell | undefined): T | null =>
  value !== null && typeof value === 'object' ? ((made.get(value) as T | undefined) ?? null) : null
