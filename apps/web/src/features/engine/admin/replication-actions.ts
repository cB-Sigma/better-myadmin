import type { Cell, ColumnMeta, PropertySpec } from '@bettermyadmin/engine-api'
import type { ReplicationActionSpec } from '../../../lib/engine/gaps.ts'

/**
 * What the replication page needs to offer an engine's actions on the rows of its report: which
 * table lists which kind, which column names the object, and whether a form can be sent.
 */

/** The kind of object each table of the report lists, by the table's id. */
export const SECTION_KIND: Readonly<Record<string, string>> = {
  slots: 'slot',
  publications: 'publication',
  subscriptions: 'subscription',
}

/** The column of a report table that names its row: the first of these the table has. */
const NAME_COLUMNS = ['name', 'slot_name', 'pubname', 'subname']

/** The name of the object a row is about, or null when the table has no name column or the cell is not text. */
export function nameIn(columns: readonly Pick<ColumnMeta, 'name'>[], row: readonly Cell[]): string | null {
  for (const wanted of NAME_COLUMNS) {
    const at = columns.findIndex((c) => c.name === wanted)
    if (at < 0) continue
    const cell = row[at]
    return typeof cell === 'string' && cell !== '' ? cell : null
  }
  return null
}

/** The actions offered on a row: every one but the one that creates. */
export function rowActions(actions: readonly ReplicationActionSpec[]): ReplicationActionSpec[] {
  return actions.filter((a) => a.id !== 'create')
}

/** "Drop publication: orders"; the label alone for an action that creates. */
export function actionTitle(label: string, name: string | undefined): string {
  return name === undefined ? label : `${label}: ${name}`
}

/** A required field of the form is still empty. */
export function formIncomplete(
  specs: readonly PropertySpec[],
  values: Readonly<Record<string, Cell>>,
): boolean {
  return specs.some((s) => {
    if (s.required !== true) return false
    const v = values[s.name]
    return v === undefined || v === null || v === ''
  })
}
