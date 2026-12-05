/**
 * Background work a request started on the user's own connection (the refresh of the suggested
 * relations): registered by session, so a logout or the end of the session stops it.
 */
const jobs = new Map<string, Set<AbortController>>()

const key = (sessionId: string, serverIndex: number) => `${sessionId}\u0000${serverIndex}`

/** Registers a job of a session's server login; the returned function unregisters it. */
export function registerBackground(
  sessionId: string,
  serverIndex: number,
  abort: AbortController,
): () => void {
  const k = key(sessionId, serverIndex)
  let set = jobs.get(k)
  if (set === undefined) {
    set = new Set()
    jobs.set(k, set)
  }
  set.add(abort)
  return () => {
    const s = jobs.get(k)
    if (s === undefined) return
    s.delete(abort)
    if (s.size === 0) jobs.delete(k)
  }
}

/** Stops the jobs of a session (of one of its servers, or all of them). */
export function abortBackground(sessionId: string, serverIndex?: number): void {
  for (const [k, set] of jobs) {
    const [id, server] = k.split('\u0000')
    if (id !== sessionId || (serverIndex !== undefined && Number(server) !== serverIndex)) continue
    for (const a of set) a.abort()
    jobs.delete(k)
  }
}

/** How many jobs are registered (tests). */
export const backgroundJobs = () => [...jobs.values()].reduce((n, s) => n + s.size, 0)
