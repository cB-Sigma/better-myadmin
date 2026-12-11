/**
 * The order statements are written in: every object after what it needs, and among the objects that
 * could come next, the one of the earliest kind, then by name. Nothing here depends on OIDs, so two
 * databases with the same contents give the same order.
 */
export interface OrderNode {
  key: string
  /** lower comes first among the nodes that are ready */
  priority: number
  /** the tie-break: schema and name */
  label: string
  deps: Set<string>
}

/**
 * Called with a dependency loop, `cycle[i]` needing `cycle[i + 1]` and the last needing the first.
 * It may change the nodes' `deps` and return nodes to add; null when it cannot break the loop.
 */
export type CycleBreaker<T> = (cycle: T[]) => T[] | null

const before = (a: OrderNode, b: OrderNode) =>
  a.priority !== b.priority
    ? a.priority < b.priority
    : a.label !== b.label
      ? a.label < b.label
      : a.key < b.key

export function topoSort<T extends OrderNode>(
  nodes: T[],
  breakCycle?: CycleBreaker<T>,
  onDroppedEdge?: (from: T, to: T) => void,
): T[] {
  const remaining = new Map<string, T>()
  for (const n of nodes) remaining.set(n.key, n)
  const out: T[] = []
  let waiting = new Map<string, number>()
  let dependents = new Map<string, string[]>()
  let ready: T[] = []

  const rebuild = () => {
    waiting = new Map()
    dependents = new Map()
    ready = []
    for (const n of remaining.values()) {
      let count = 0
      for (const d of n.deps) {
        if (d === n.key || !remaining.has(d)) continue
        count++
        const list = dependents.get(d)
        if (list) list.push(n.key)
        else dependents.set(d, [n.key])
      }
      waiting.set(n.key, count)
      if (count === 0) ready.push(n)
    }
  }
  rebuild()

  while (remaining.size > 0) {
    if (ready.length === 0) {
      // a loop: walk from the earliest node along what it still waits for until a node repeats
      let start: T | undefined
      for (const n of remaining.values()) if (!start || before(n, start)) start = n
      const path: T[] = []
      const seen = new Map<string, number>()
      let at = start as T
      while (!seen.has(at.key)) {
        seen.set(at.key, path.length)
        path.push(at)
        let next: T | undefined
        for (const d of at.deps) {
          const c = d === at.key ? undefined : remaining.get(d)
          if (c && (!next || before(c, next))) next = c
        }
        at = next as T
      }
      const cycle = path.slice(seen.get(at.key))
      const added = breakCycle?.(cycle) ?? null
      if (added === null) {
        const from = cycle[0] as T
        const to = (cycle[1] ?? cycle[0]) as T
        from.deps.delete(to.key)
        onDroppedEdge?.(from, to)
      } else for (const n of added) remaining.set(n.key, n)
      rebuild()
      continue
    }
    let best = 0
    for (let i = 1; i < ready.length; i++) if (before(ready[i] as T, ready[best] as T)) best = i
    const node = ready[best] as T
    ready[best] = ready[ready.length - 1] as T
    ready.pop()
    remaining.delete(node.key)
    out.push(node)
    for (const k of dependents.get(node.key) ?? []) {
      const left = (waiting.get(k) ?? 0) - 1
      waiting.set(k, left)
      if (left === 0) {
        const n = remaining.get(k)
        if (n) ready.push(n)
      }
    }
  }
  return out
}
