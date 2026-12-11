/**
 * The query history of the neutral query page: the scripts that were run, newest first, kept in
 * this browser per server and database (docs/architecture/18-multi-engine.md#the-postgresql-pages-second-slice).
 * It is a convenience of one browser: bounded, never sent anywhere, and every access is guarded,
 * because storage can be absent, full or blocked.
 */

export interface HistoryEntry {
  text: string
  /** Milliseconds since the epoch. */
  at: number
  /** The run ended with an error. */
  failed: boolean
}

export const HISTORY_MAX = 50
/** A script longer than this is not kept (a pasted dump is not something to recall). */
export const HISTORY_MAX_CHARS = 20_000

export const historyKey = (server: number, database: string | null): string =>
  `bma.engine.history.${server}.${database ?? ''}`

const isEntry = (v: unknown): v is HistoryEntry =>
  v !== null &&
  typeof v === 'object' &&
  typeof (v as HistoryEntry).text === 'string' &&
  typeof (v as HistoryEntry).at === 'number' &&
  typeof (v as HistoryEntry).failed === 'boolean'

/** What the stored text holds; anything unreadable is an empty history. */
export function parseHistory(raw: string | null): HistoryEntry[] {
  if (raw === null) return []
  try {
    const v: unknown = JSON.parse(raw)
    return Array.isArray(v) ? v.filter(isEntry).slice(0, HISTORY_MAX) : []
  } catch {
    return []
  }
}

/** The history with one more run at the front; the same script moves up instead of repeating. */
export function addToHistory(list: readonly HistoryEntry[], entry: HistoryEntry): HistoryEntry[] {
  const text = entry.text.trim()
  if (text === '' || text.length > HISTORY_MAX_CHARS) return [...list]
  return [{ ...entry, text }, ...list.filter((e) => e.text !== text)].slice(0, HISTORY_MAX)
}

export function loadHistory(key: string): HistoryEntry[] {
  try {
    return parseHistory(localStorage.getItem(key))
  } catch {
    return []
  }
}

export function saveHistory(key: string, list: readonly HistoryEntry[]): void {
  try {
    if (list.length === 0) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(list))
  } catch {
    // no storage, or it is full: the history is lost, nothing else
  }
}
