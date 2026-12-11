/**
 * Arranging a diagram. Tables that are joined by relations are kept together as a group; inside a
 * group they stand in columns by how far they are from the tables nothing refers to further, so
 * references run left to right. Groups, and then the tables without relations, are set side by
 * side in rows that wrap at the width given, so the diagram reads within the visible canvas.
 */

export interface LayoutBox {
  key: string
  width: number
  height: number
}

/** `left` clears the Designer's side menu, which lies over the canvas. */
export const LAYOUT = { left: 90, top: 20, gapX: 80, gapY: 30, minWidth: 400 }

interface Block {
  width: number
  height: number
  /** Positions relative to the block's top left corner. */
  at: Map<string, { x: number; y: number }>
}

const byKey = (a: LayoutBox, b: LayoutBox): number => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)

/**
 * `relations`: [referencing, referenced] keys. `width`: the room across, from `LAYOUT.left`, the
 * diagram should keep within; a single table or column wider than that still gets a row of its own.
 * A table's column is one past the furthest table it refers to; a cycle is cut where it is met.
 */
export function autoLayout(
  boxes: readonly LayoutBox[],
  relations: ReadonlyArray<readonly [string, string]>,
  width = 1200,
): Map<string, { x: number; y: number }> {
  const room = Math.max(LAYOUT.minWidth, width)
  const known = new Map(boxes.map((b) => [b.key, b]))
  const refs = new Map<string, Set<string>>()
  const near = new Map<string, Set<string>>()
  const link = (m: Map<string, Set<string>>, a: string, b: string) => {
    let set = m.get(a)
    if (set === undefined) {
      set = new Set()
      m.set(a, set)
    }
    set.add(b)
  }
  for (const [from, to] of relations) {
    if (from === to || !known.has(from) || !known.has(to)) continue
    link(refs, from, to)
    link(near, from, to)
    link(near, to, from)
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

  // groups of tables joined by relations, each with its tables in key order
  const sorted = [...boxes].sort(byKey)
  const seen = new Set<string>()
  const groups: LayoutBox[][] = []
  const alone: LayoutBox[] = []
  for (const b of sorted) {
    if (seen.has(b.key)) continue
    if (!near.has(b.key)) {
      alone.push(b)
      continue
    }
    const group: LayoutBox[] = []
    const todo = [b.key]
    seen.add(b.key)
    while (todo.length > 0) {
      const key = todo.pop() as string
      group.push(known.get(key) as LayoutBox)
      for (const n of near.get(key) ?? []) {
        if (seen.has(n)) continue
        seen.add(n)
        todo.push(n)
      }
    }
    groups.push(group.sort(byKey))
  }
  // the largest group first; equal ones in key order
  groups.sort((a, b) => b.length - a.length || byKey(a[0] as LayoutBox, b[0] as LayoutBox))

  const blocks: Block[] = groups.map((g) => groupBlock(g, rankOf, room))
  for (const b of alone)
    blocks.push({ width: b.width, height: b.height, at: new Map([[b.key, { x: 0, y: 0 }]]) })

  // rows of blocks that wrap at the room across
  const at = new Map<string, { x: number; y: number }>()
  let x = 0
  let y = LAYOUT.top
  let rowHeight = 0
  for (const block of blocks) {
    if (x > 0 && x + block.width > room) {
      y += rowHeight + LAYOUT.gapY * 2
      x = 0
      rowHeight = 0
    }
    for (const [key, p] of block.at) at.set(key, { x: LAYOUT.left + x + p.x, y: y + p.y })
    x += block.width + LAYOUT.gapX
    rowHeight = Math.max(rowHeight, block.height)
  }
  return at
}

/** A group's tables in columns by rank; columns that do not fit across go on in a band below. */
function groupBlock(group: readonly LayoutBox[], rankOf: (key: string) => number, room: number): Block {
  const columns: LayoutBox[][] = []
  for (const b of group) {
    const r = rankOf(b.key)
    while (columns.length <= r) columns.push([])
    columns[r]?.push(b)
  }
  const at = new Map<string, { x: number; y: number }>()
  let x = 0
  let y = 0
  let bandHeight = 0
  let width = 0
  for (const col of columns) {
    if (col.length === 0) continue
    const colWidth = Math.max(...col.map((b) => b.width))
    const colHeight = col.reduce((h, b) => h + b.height, 0) + LAYOUT.gapY * (col.length - 1)
    if (x > 0 && x + colWidth > room) {
      y += bandHeight + LAYOUT.gapY * 2
      x = 0
      bandHeight = 0
    }
    let cy = y
    for (const b of col) {
      at.set(b.key, { x, y: cy })
      cy += b.height + LAYOUT.gapY
    }
    width = Math.max(width, x + colWidth)
    x += colWidth + LAYOUT.gapX
    bandHeight = Math.max(bandHeight, colHeight)
  }
  return { width, height: y + bandHeight, at }
}
