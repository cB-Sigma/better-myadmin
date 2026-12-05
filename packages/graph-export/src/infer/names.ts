/**
 * Suggested relations (X66): matching a column to the table its name points at
 * (`customer_id` → `customers.id`). Fixed rules on the names; simple English plurals.
 */

/** `customerId` / `Customer-ID` / `customer_id` → `customer_id` */
export function snake(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase()
}

/** The singular of the last word (`order_items` → `order_item`, `categories` → `category`). */
export function singular(word: string): string {
  if (/ies$/.test(word) && word.length > 4) return `${word.slice(0, -3)}y`
  if (/(sses|shes|ches|xes|zes)$/.test(word)) return word.slice(0, -2)
  if (/ses$/.test(word) && word.length > 4) return word.slice(0, -1)
  if (/s$/.test(word) && !/(ss|us|is)$/.test(word) && word.length > 2) return word.slice(0, -1)
  return word
}

/** The prefix every table name starts with (`wp_`, `tbl_`), or '' — at least three tables share it. */
export function commonPrefix(tables: readonly string[]): string {
  const names = tables.map(snake)
  if (names.length < 3) return ''
  const first = names[0] as string
  let at = first.indexOf('_')
  let best = ''
  while (at > 0) {
    const p = first.slice(0, at + 1)
    if (!names.every((n) => n.startsWith(p) && n.length > p.length)) break
    best = p
    at = first.indexOf('_', at + 1)
  }
  return best
}

const GENERIC_KEYS = new Set(['id', 'uuid', 'guid', 'code', 'name', 'key', 'no', 'number'])

export type NameRule = 'table_key' | 'id_table' | 'table' | 'same_key' | 'parent'

/**
 * How `column` names the single-column key `key` of `table` (whose name has `prefix` stripped), or
 * null. `ownTable`: the column's own table, for the `parent_id` self-reference.
 */
export function nameMatch(
  column: string,
  table: string,
  key: string,
  opts: { prefix: string; self: boolean; keyIsPrimary: boolean },
): NameRule | null {
  const c = snake(column)
  const k = snake(key)
  let t = snake(table)
  if (opts.prefix !== '' && t.startsWith(opts.prefix)) t = t.slice(opts.prefix.length)
  const stem = singular(t)
  if (stem === '' || c === '') return null
  if (opts.self) {
    // a row's parent in its own table: parent_id, parent_<key>
    return c !== k && (c === `parent_${k}` || c === 'parent' || (k !== 'id' && c === 'parent_id'))
      ? 'parent'
      : null
  }
  const ends = (s: string, tail: string) => s === tail || s.endsWith(`_${tail}`)
  // <table>_<key>: customer_id, billing_customer_id, customers_id
  if (ends(c, `${stem}_${k}`) || ends(c, `${t}_${k}`)) return 'table_key'
  if (k === 'id' && (c === `id_${stem}` || c === `id_${t}`)) return 'id_table'
  // the key carries the table's name itself: orders.customer_id → customers.customer_id
  if (opts.keyIsPrimary && c === k && !GENERIC_KEYS.has(k)) return 'same_key'
  if (opts.keyIsPrimary && (c === stem || c === t)) return 'table'
  return null
}
