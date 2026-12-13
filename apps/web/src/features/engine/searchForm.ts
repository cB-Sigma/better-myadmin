import type { TypeInfo } from '@bettermyadmin/engine-api'
import type { FilterRow } from './records.ts'

/**
 * The table Search page's form as data (docs/architecture/18-multi-engine.md#the-postgresql-pages-second-slice):
 * one line per column — an operator of the column's type and its operands — and the browse filter
 * the filled lines make. Nothing here knows an engine: the operators are the type catalogue's.
 */

type Operators = TypeInfo['operators']

/** What is entered for one column. `op` is '' until one is chosen: the type's first operator then. */
export interface ExampleEntry {
  op: string
  values: string[]
}

export const emptyEntry = (): ExampleEntry => ({ op: '', values: ['', ''] })

/**
 * The operator a line uses: the chosen one, else the first of the type that compares with a value
 * (an engine may list IS NULL first; a line that starts there has no box to type in).
 */
export function entryOperator(
  entry: ExampleEntry,
  operators: Operators | undefined,
): Operators[number] | undefined {
  if (operators === undefined) return undefined
  return operators.find((o) => o.op === entry.op) ?? operators.find((o) => o.operands !== 0) ?? operators[0]
}

/**
 * The filter rows of the lines that say something: an operand was typed, or an operator without
 * operands (IS NULL) was chosen on purpose. A line left as it came says nothing.
 */
export function exampleRows(
  fields: readonly string[],
  entries: ReadonlyMap<string, ExampleEntry>,
  operatorsOf: (field: string) => Operators | undefined,
): FilterRow[] {
  const rows: FilterRow[] = []
  for (const field of fields) {
    const entry = entries.get(field)
    if (entry === undefined) continue
    const op = entryOperator(entry, operatorsOf(field))
    if (op === undefined) continue
    const [a = '', b = ''] = entry.values
    if (op.operands === 0) {
      // only when chosen: a type whose first operator takes no operand would filter by itself
      if (entry.op === op.op) rows.push({ field, op: op.op, values: [] })
    } else if (op.operands === 2) {
      if (a !== '' && b !== '') rows.push({ field, op: op.op, values: [a, b] })
    } else if (a.trim() !== '' || (op.operands === 1 && a !== ''))
      rows.push({ field, op: op.op, values: [a] })
  }
  return rows
}
