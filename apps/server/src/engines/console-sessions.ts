import type { Session, SessionTarget } from '@bettermyadmin/engine-api/server'

/**
 * The sessions of console tabs (capability `query.session`): temporary tables, `SET` and an open
 * transaction belong to a connection, so a tab keeps one between requests. A session is held until
 * the tab closes it, the login ends, or it was idle for `idleMs`; a login holds at most `perLogin`.
 *
 * Also what `execute/cancel` needs: which statement of a tab (or of a named run on a pooled
 * session) is running, and on which connection.
 */
export interface ConsoleSessionsOptions {
  idleMs?: number
  perLogin?: number
}

interface Held {
  session: Session
  /** The scope the session was opened in, as a key: a tab that moves to another database gets a new one. */
  scopeKey: string
  lastUsed: number
  busy: boolean
}

export class ConsoleBusyError extends Error {}

const SEP = '\u0000'

export class ConsoleSessions {
  readonly #held = new Map<string, Held>()
  readonly #running = new Map<string, SessionTarget>()
  readonly #idleMs: number
  readonly #perLogin: number

  constructor(opts: ConsoleSessionsOptions = {}) {
    this.#idleMs = opts.idleMs ?? 10 * 60_000
    this.#perLogin = opts.perLogin ?? 8
  }

  /**
   * The tab's session for one run: the one it holds when it is in the same scope, a new one
   * otherwise. A tab runs one request at a time. `done` gives it back; `discard` when it must not
   * be used again (a connection error).
   */
  async take(
    loginKey: string,
    tab: string,
    scopeKey: string,
    open: () => Promise<Session>,
  ): Promise<{ session: Session; done(): void; discard(): void }> {
    const key = `${loginKey}${SEP}${tab}`
    let held = this.#held.get(key)
    if (held?.busy) throw new ConsoleBusyError()
    if (held !== undefined && held.scopeKey !== scopeKey) {
      this.#held.delete(key)
      held.session.destroy()
      held = undefined
    }
    if (held === undefined) {
      this.evictIdle()
      const mine = [...this.#held].filter(([k]) => k.startsWith(`${loginKey}${SEP}`))
      // the tab that was quiet the longest makes room
      if (mine.length >= this.#perLogin) {
        const idle = mine.filter(([, h]) => !h.busy).sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0]
        if (idle !== undefined) {
          this.#held.delete(idle[0])
          idle[1].session.destroy()
        }
      }
      held = { session: await open(), scopeKey, lastUsed: Date.now(), busy: false }
      // another request of the tab opened one meanwhile
      const raced = this.#held.get(key)
      if (raced !== undefined) {
        held.session.destroy()
        throw new ConsoleBusyError()
      }
      this.#held.set(key, held)
    }
    const h = held
    h.busy = true
    return {
      session: h.session,
      done: () => {
        h.busy = false
        h.lastUsed = Date.now()
      },
      discard: () => {
        if (this.#held.get(key) === h) this.#held.delete(key)
        h.session.destroy()
      },
    }
  }

  /** Ends a tab's session. False when it holds none. */
  close(loginKey: string, tab: string): boolean {
    const key = `${loginKey}${SEP}${tab}`
    const held = this.#held.get(key)
    if (held === undefined) return false
    this.#held.delete(key)
    held.session.destroy()
    return true
  }

  /** Marks what a tab or a named run is executing, until the returned function is called. */
  running(loginKey: string, name: string, target: SessionTarget): () => void {
    const key = `${loginKey}${SEP}${name}`
    this.#running.set(key, target)
    return () => {
      if (this.#running.get(key) === target) this.#running.delete(key)
    }
  }

  /** The connection a tab or run is executing on; null when it runs nothing. */
  target(loginKey: string, name: string): SessionTarget | null {
    return this.#running.get(`${loginKey}${SEP}${name}`) ?? null
  }

  dropLogin(loginKey: string): void {
    for (const [key, held] of [...this.#held]) {
      if (!key.startsWith(`${loginKey}${SEP}`)) continue
      this.#held.delete(key)
      held.session.destroy()
    }
    for (const key of [...this.#running.keys()]) {
      if (key.startsWith(`${loginKey}${SEP}`)) this.#running.delete(key)
    }
  }

  evictIdle(now = Date.now()): void {
    for (const [key, held] of [...this.#held]) {
      if (held.busy || now - held.lastUsed <= this.#idleMs) continue
      this.#held.delete(key)
      held.session.destroy()
    }
  }

  closeAll(): void {
    for (const held of this.#held.values()) held.session.destroy()
    this.#held.clear()
    this.#running.clear()
  }

  /** How many sessions are held (tests). */
  get size(): number {
    return this.#held.size
  }
}
