import type { PlanNode } from '@bettermyadmin/engine-api/server'

export interface PlanRow {
  node: PlanNode
  depth: number
  /** The path of child indexes from the root: the row's key. */
  key: string
  /** The node's own share of the whole run, 0..1; null when nodes were not timed. */
  share: number | null
  /** Rows the node really gave over all its loops; null when the statement did not run. */
  actualRows: number | null
  /**
   * How far the planner's estimate was off: actual over estimated when more came, estimated over
   * actual when fewer (always >= 1); null when one of them is missing.
   */
  misestimate: { factor: number; direction: 'under' | 'over' } | null
}

/** The nodes of a plan top down, each with its depth and how it compares with the whole. */
export function planRows(root: PlanNode): PlanRow[] {
  const total = sumExclusive(root)
  const rows: PlanRow[] = []
  const walk = (node: PlanNode, depth: number, key: string) => {
    const actualRows = node.actual === null ? null : node.actual.rows
    rows.push({
      node,
      depth,
      key,
      share: node.exclusiveMs === null || total <= 0 ? null : Math.max(0, node.exclusiveMs) / total,
      actualRows,
      misestimate: misestimate(node.rows, actualRows),
    })
    node.children.forEach((c, i) => walk(c, depth + 1, `${key}.${i}`))
  }
  walk(root, 0, '0')
  return rows
}

function sumExclusive(node: PlanNode): number {
  return Math.max(0, node.exclusiveMs ?? 0) + node.children.reduce((a, c) => a + sumExclusive(c), 0)
}

export function misestimate(estimated: number | null, actual: number | null): PlanRow['misestimate'] {
  if (estimated === null || actual === null) return null
  const e = Math.max(estimated, 1)
  const a = Math.max(actual, 1)
  return a >= e ? { factor: a / e, direction: 'under' } : { factor: e / a, direction: 'over' }
}

/** Milliseconds as a person reads them. */
export function formatMs(ms: number | null): string {
  if (ms === null) return ''
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`
  return `${ms.toFixed(ms < 10 ? 3 : 1)} ms`
}

/** What a node works on: its relation with its alias, and the index it uses. */
export function nodeTarget(n: PlanNode): string {
  const parts: string[] = []
  if (n.relation !== null)
    parts.push(n.alias !== null && n.alias !== n.relation ? `${n.relation} ${n.alias}` : n.relation)
  if (n.index !== null) parts.push(`[${n.index}]`)
  return parts.join(' ')
}
