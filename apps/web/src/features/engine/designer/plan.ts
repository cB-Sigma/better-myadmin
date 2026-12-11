import { type Cell, type PropertySpec, listCell, mapCell } from '@bettermyadmin/engine-api'

/**
 * What a change will do, statement by statement. An engine that plans its changes says, above each
 * statement of a preview, what the statement costs (`-- [rewrite, long-lock] why`) and, above the
 * first, what the person should know (`-- Note: …`). Read here so the confirmation can show it as
 * more than a comment. A preview without such comments is a plan whose steps have no class.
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

const HEAD = /^-- \[([^\]]*)\] ?(.*)$/
const NOTE = /^-- Note: ?(.*)$/

/** One statement of a preview, with the comment above it taken apart. */
export function parseStatement(text: string): { warnings: string[]; step: PlanStep; classed: boolean } {
  const lines = text.split('\n')
  const warnings: string[] = []
  const classes: string[] = []
  const note: string[] = []
  let i = 0
  let classed = false
  for (; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (!line.startsWith('--')) break
    const head = HEAD.exec(line)
    if (head !== null && !classed) {
      classed = true
      classes.push(
        ...(head[1] ?? '')
          .split(',')
          .map((c) => c.trim())
          .filter((c) => c !== ''),
      )
      if ((head[2] ?? '') !== '') note.push(head[2] ?? '')
      continue
    }
    const warn = NOTE.exec(line)
    if (warn !== null && !classed) warnings.push(warn[1] ?? '')
    else if (classed) note.push(line.replace(/^-- ?/, ''))
    // a comment before the classes that is no note belongs to the statement
    else break
  }
  if (!classed) return { warnings: [], step: { classes: [], note: '', sql: text.trim() }, classed: false }
  return {
    warnings,
    step: { classes, note: note.join('\n'), sql: lines.slice(i).join('\n').trim() },
    classed: true,
  }
}

export function parsePlan(statements: readonly { text: string }[]): ChangePlan {
  const plan: ChangePlan = { warnings: [], steps: [], classed: false }
  for (const s of statements) {
    const p = parseStatement(s.text)
    plan.warnings.push(...p.warnings)
    plan.steps.push(p.step)
    plan.classed ||= p.classed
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
 * Fields a form carries without showing them: the name a record had when it was read, by which the
 * engine tells a rename from a drop and an add. (The description has no flag for it yet.)
 */
export const HIDDEN_ITEM_FIELDS: ReadonlySet<string> = new Set(['was'])

/** The fields of a record that apply: all when creating; when altering, also the alter-only ones. */
export function itemFields(item: readonly PropertySpec[], mode: 'create' | 'alter'): PropertySpec[] {
  return item.filter((s) => !HIDDEN_ITEM_FIELDS.has(s.name) && (s.on === undefined || s.on.includes(mode)))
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
  for (const s of item)
    if (s.default !== undefined && !HIDDEN_ITEM_FIELDS.has(s.name)) row[s.name] = s.default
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
