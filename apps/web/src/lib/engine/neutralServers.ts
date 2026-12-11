/**
 * Which servers of this session are served by the engine-neutral pages, for the one place that
 * cannot ask the query cache: a route's `validateSearch`, which only sees the query string
 * (docs/architecture/18-multi-engine.md#the-postgresql-pages-second-slice). The neutral pages mark
 * their server when they mount; nothing is ever marked on a server of the ported pages, so there
 * every answer is `false` and nothing changes.
 */
const marked = new Set<number>()

export function markNeutralServer(server: number): void {
  marked.add(server)
}

/** Is the server an address names (`/s/<n>/…`) one of the neutral pages? */
export function isNeutralAddress(pathname: string): boolean {
  const m = pathname.match(/\/s\/(\d+)(?:\/|$)/)
  return m !== null && marked.has(Number(m[1]))
}
