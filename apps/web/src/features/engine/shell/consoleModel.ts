import type { ObjectRef } from '@bettermyadmin/engine-api'
import type { HistoryEntry } from '../history.ts'

/** One line of the console drawer's list. */
export interface EngineConsoleMessage {
  id: string
  text: string
  /** The database it ran in ('' on a page of no database). */
  database: string
  state: 'pending' | 'successed' | 'failed' | null
  /** A script of the stored history, shown at start. */
  history: boolean
  hidden: boolean
  expanded: boolean
  /** Milliseconds since the epoch. */
  at: number
}

/**
 * Where a script typed in the console runs: the namespace of the page — the schema or the database
 * it shows, the one a table's page is in, or the server.
 */
export function consoleNamespace(current: ObjectRef): ObjectRef {
  return { server: current.server, path: current.path.filter((s) => s.kind !== 'table') }
}

/** The stored history as the lines the console starts with: oldest first, as they were run. */
export function historyMessages(
  history: readonly HistoryEntry[],
  database: string,
  shown: boolean,
): EngineConsoleMessage[] {
  return [...history].reverse().map((h, i) => ({
    id: `h${i}:${h.at}`,
    text: h.text,
    database,
    state: null,
    history: true,
    hidden: !shown,
    expanded: false,
    at: h.at,
  }))
}

/**
 * The list after the query page said how a script ended: the line that waited for it gets its
 * state; a script run on the page itself becomes a line of its own.
 */
export function withRan(
  list: readonly EngineConsoleMessage[],
  ran: { text: string; database: string; failed: boolean },
  fresh: { id: string; at: number; expanded: boolean },
): EngineConsoleMessage[] {
  const state = ran.failed ? 'failed' : 'successed'
  const waiting = list.findIndex((m) => m.state === 'pending' && m.text.trim() === ran.text.trim())
  if (waiting !== -1) return list.map((m, i) => (i === waiting ? { ...m, state } : m))
  return [
    ...list,
    {
      id: fresh.id,
      text: ran.text,
      database: ran.database,
      state,
      history: false,
      hidden: false,
      expanded: fresh.expanded,
      at: fresh.at,
    },
  ]
}

/** Clear: failed lines go, the others are hidden until History shows them again. */
export const cleared = (list: readonly EngineConsoleMessage[]): EngineConsoleMessage[] =>
  list.filter((m) => m.state !== 'failed').map((m) => ({ ...m, hidden: true, expanded: false }))

/** The nth last script of the list (1 is the newest), for the arrow keys of the input. */
export function nthLast(list: readonly EngineConsoleMessage[], n: number): string | null {
  const i = list.length - n
  return i < 0 ? null : (list[i]?.text ?? null)
}
