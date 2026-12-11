/**
 * Arranging a diagram: tables in columns by how far they are from the tables nothing refers to
 * further, so that references run left to right, each column stacked top to bottom.
 */

export interface LayoutBox {
  key: string
  width: number
  height: number
}

/** `left` clears the Designer's side menu, which lies over the canvas. */
export const LAYOUT = { left: 90, top: 20, gapX: 80, gapY: 30 }

/**
 * `relations`: [referencing, referenced] keys. A table's column is one past the furthest table it
 * refers to; a cycle is cut where it is met. Tables without relations follow in the last columns,
 * wrapped to the height of the tallest related column.
 */
export function autoLayout(
  boxes: readonly LayoutBox[],
  relations: ReadonlyArray<readonly [string, string]>,
): Map<string, { x: number; y: number }> {
  const known = new Set(boxes.map((b) => b.key))
  const refs = new Map<string, Set<string>>()
  const related = new Set<string>()
  for (const [from, to] of relations) {
    if (from === to || !known.has(from) || !known.has(to)) continue
    let set = refs.get(from)
    if (set === undefined) {
      set = new Set()
      refs.set(from, set)
    }
    set.add(to)
    related.add(from)
    related.add(to)
  }
  const rank = new Map<string, number>()
  const open = new Set<string>()
  const rankOf = (key: string): number => {
    const got = rank.get(key)
    if (got !== undefined) return got
    if (open.has(key)) return 0
    open.add(key)
    let r = 0
    for (const to of refs.get(key) ?? []) r = Math.max(r, rankOf(to) + 1)
    open.delete(key)
    rank.set(key, r)
    return r
  }
  const columns: LayoutBox[][] = []
  const sorted = [...boxes].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  for (const b of sorted) {
    if (!related.has(b.key)) continue
    const r = rankOf(b.key)
    while (columns.length <= r) columns.push([])
    columns[r]?.push(b)
  }
  const heightOf = (col: readonly LayoutBox[]) => col.reduce((h, b) => h + b.height + LAYOUT.gapY, 0)
  const limit = Math.max(600, ...columns.map(heightOf))
  let column: LayoutBox[] = []
  for (const b of sorted) {
    if (related.has(b.key)) continue
    if (column.length > 0 && heightOf(column) + b.height > limit) {
      columns.push(column)
      column = []
    }
    column.push(b)
  }
  if (column.length > 0) columns.push(column)

  const at = new Map<string, { x: number; y: number }>()
  let x = LAYOUT.left
  for (const col of columns) {
    if (col.length === 0) continue
    let y = LAYOUT.top
    for (const b of col) {
      at.set(b.key, { x, y })
      y += b.height + LAYOUT.gapY
    }
    x += Math.max(...col.map((b) => b.width)) + LAYOUT.gapX
  }
  return at
}
