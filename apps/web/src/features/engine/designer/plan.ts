import { type Cell, type PropertySpec, listCell, mapCell } from '@bettermyadmin/engine-api'

/**
 * What a change will do, statement by statement. An engine that plans its changes says, with each
 * statement of a preview, what the statement costs (its safety classes and a note) and, with the
 * first, what the person should know. A preview without them is a plan whose steps have no class.
 */
export interface PlanStep {
  /** The safety classes, as the engine names them. */
  classes: string[]
  note: string
  sql: string
}
export interface ChangePlan {
  warnings: string[]
  steps: PlanStep[]
  /** True when at least one statement came with its classes. */
  classed: boolean
}

/** What an engine says of one statement of a preview: the statement, and its plan where it has one. */
export interface PreviewStatement {
  text: string
  step?:
    | { classes: readonly string[]; note: string; warnings: readonly string[]; statement: string }
    | undefined
}

/** The plan of a preview: a statement that came without its classes is a step that has none. */
export function parsePlan(statements: readonly PreviewStatement[]): ChangePlan {
  const plan: ChangePlan = { warnings: [], steps: [], classed: false }
  for (const s of statements) {
    if (s.step === undefined) {
      plan.steps.push({ classes: [], note: '', sql: s.text.trim() })
      continue
    }
    plan.warnings.push(...s.step.warnings)
    plan.steps.push({ classes: [...s.step.classes], note: s.step.note, sql: s.step.statement })
    plan.classed = true
  }
  return plan
}

export const isDestructive = (plan: ChangePlan): boolean =>
  plan.steps.some((s) => s.classes.includes('destructive'))

/** How serious a class is, for the colour of its mark and the order of a summary. */
export const CLASS_TONE: Record<string, 'neutral' | 'good' | 'warn' | 'bad'> = {
  metadata: 'good',
  scan: 'neutral',
  rewrite: 'warn',
  'long-lock': 'warn',
  'non-transactional': 'warn',
  destructive: 'bad',
}

/** The classes a plan has, each once, the gravest first. */
export function classSummary(plan: ChangePlan): string[] {
  const order = ['destructive', 'non-transactional', 'long-lock', 'rewrite', 'scan', 'metadata']
  const seen = new Set(plan.steps.flatMap((s) => s.classes))
  return [...order.filter((c) => seen.has(c)), ...[...seen].filter((c) => !order.includes(c)).sort()]
}

// ── lists of records (the columns of a table, the checks of a domain) ──────────────────────────

export type Row = Record<string, Cell>

/** The records of a list value; anything else is no record. */
export function rowsOf(value: Cell | undefined): Row[] {
  if (value === null || value === undefined || typeof value !== 'object' || !('list' in value)) return []
  return value.list.map((i) => (i !== null && typeof i === 'object' && 'map' in i ? { ...i.map } : {}))
}
/** Records as the list value a form sends. */
export const recordsCell = (rows: readonly Row[]): Cell => listCell(rows.map((r) => mapCell(r)))

/**
 * The fields of a record that are shown: all when creating; when altering, also the alter-only
 * ones. A hidden field (the name a record was read with) is carried and never shown.
 */
export function itemFields(item: readonly PropertySpec[], mode: 'create' | 'alter'): PropertySpec[] {
  return item.filter((s) => s.hidden !== true && (s.on === undefined || s.on.includes(mode)))
}

/** Which fields of a record sit in its row; the rest open below it. */
export function splitFields(
  fields: readonly PropertySpec[],
  inline = 5,
): { main: PropertySpec[]; more: PropertySpec[] } {
  const fits = (s: PropertySpec) => s.type !== 'textarea' && s.type !== 'list' && s.type !== 'multiselect'
  const main = fields.filter(fits).slice(0, inline)
  return { main, more: fields.filter((s) => !main.includes(s)) }
}

/** A new record: the defaults of its fields. */
export function blankRow(item: readonly PropertySpec[]): Row {
  const row: Row = {}
  for (const s of item) if (s.default !== undefined && s.hidden !== true) row[s.name] = s.default
  return row
}

const empty = (c: Cell | undefined) => c === undefined || c === null || c === ''

/** Records ready to send: a row nothing was typed into is left out, empty optional text is "none". */
export function cleanRows(item: readonly PropertySpec[], rows: readonly Row[]): Row[] {
  const blank = blankRow(item)
  return rows
    .filter((r) => Object.keys(r).some((k) => !empty(r[k]) && r[k] !== blank[k]))
    .map((r) => {
      const out: Row = {}
      for (const [k, v] of Object.entries(r)) out[k] = v === '' ? null : v
      return out
    })
}

/** True when a required field of a record that is being filled is still empty. */
export function rowsIncomplete(item: readonly PropertySpec[], rows: readonly Row[]): boolean {
  const required = item.filter((s) => s.required === true)
  return cleanRows(item, rows).some((r) => required.some((s) => empty(r[s.name])))
}
