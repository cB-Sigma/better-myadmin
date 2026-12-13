import type { Session, SessionTarget } from '@bettermyadmin/engine-api/server'

/**
 * The sessions of console tabs (capability `query.session`): temporary tables, `SET` and an open
 * transaction belong to a connection, so a tab keeps one between requests. A session is held until
 * the tab closes it, the login ends, or it was idle for `idleMs` (`openIdleMs` while it has a
 * transaction open: ending it rolls that back); a login holds at most `perLogin`.
 *
 * A session that is ended with a transaction open is remembered: the tab's next request is told
 * (`ConsoleExpiredError`) instead of quietly getting a new session in which its work is gone.
 *
 * Also what `execute/cancel` needs: which statement of a tab (or of a named run on a pooled
 * session) is running, and on which connection.
 */
export interface ConsoleSessionsOptions {
  idleMs?: number
  /** For a session with an open transaction; never less than `idleMs`. */
  openIdleMs?: number
  perLogin?: number
  /** The clock (tests). */
  now?: () => number
}

type Transaction = 'idle' | 'open' | 'failed' | null

interface Held {
  session: Session
  /** The scope the session was opened in, as a key: a tab that moves to another database gets a new one. */
  scopeKey: string
  lastUsed: number
  busy: boolean
  /** As the last run left it. */
  transaction: Transaction
  /** A read between runs is using the session (`borrow`): settles when it is given back. */
  reading?: Promise<void> | undefined
}

export class ConsoleBusyError extends Error {}

/** The login holds as many sessions as it may, and every one of them is running something. */
export class ConsoleLimitError extends ConsoleBusyError {}

/** The tab's session was ended while idle, and the transaction it had open was rolled back. */
export class ConsoleExpiredError extends Error {
  constructor(
    /** When it was found idle beyond its limit. */
    readonly at: number,
    readonly idleMs: number,
  ) {
    super('The session of this console was ended while idle')
  }
}

export interface ConsoleState {
  alive: boolean
  transaction: Transaction
  /** Epoch milliseconds; null when the tab holds no session. */
  idleExpiresAt: number | null
  expired: boolean
}

const SEP = '\u0000'
/** How many ended sessions are remembered at most, and for how long. */
const MAX_EXPIRED = 2000
const EXPIRED_KEPT_MS = 24 * 3600_000

/** A transaction that ending the session loses: open, or failed and waiting for its rollback. */
const inTransaction = (t: Transaction): boolean => t === 'open' || t === 'failed'

export class ConsoleSessions {
  readonly #held = new Map<string, Held>()
  readonly #running = new Map<string, { target: SessionTarget; cancel: (() => Promise<void>) | null }>()
  /** Sessions being opened, per login: they count before the server has answered. */
  readonly #opening = new Map<string, number>()
  readonly #expired = new Map<string, { at: number; idleMs: number }>()
  readonly #idleMs: number
  readonly #openIdleMs: number
  readonly #perLogin: number
  readonly #now: () => number

  constructor(opts: ConsoleSessionsOptions = {}) {
    this.#idleMs = opts.idleMs ?? 10 * 60_000
    this.#openIdleMs = Math.max(opts.openIdleMs ?? 60 * 60_000, this.#idleMs)
    this.#perLogin = opts.perLogin ?? 8
    this.#now = opts.now ?? (() => Date.now())
  }

  /** The idle limits, in seconds. */
  get limits(): { idleTimeout: number; transactionIdleTimeout: number } {
    return {
      idleTimeout: Math.round(this.#idleMs / 1000),
      transactionIdleTimeout: Math.round(this.#openIdleMs / 1000),
    }
  }

  #limit(held: Held): number {
    return inTransaction(held.transaction) ? this.#openIdleMs : this.#idleMs
  }

  /** Ends a held session that nobody asked to end; a lost transaction is remembered for its tab. */
  #reap(key: string, held: Held): void {
    this.#held.delete(key)
    held.session.destroy()
    if (!inTransaction(held.transaction)) return
    const now = this.#now()
    this.#expired.set(key, { at: now, idleMs: now - held.lastUsed })
    for (const [k, e] of this.#expired) {
      if (this.#expired.size <= MAX_EXPIRED && now - e.at <= EXPIRED_KEPT_MS) break
      this.#expired.delete(k)
    }
  }

  /**
   * The tab's session for one run: the one it holds when it is in the same scope, a new one
   * otherwise. A tab runs one request at a time. `done` gives it back with the state of its
   * transaction; `discard` when it must not be used again (a connection error).
   *
   * Throws `ConsoleExpiredError`, once, when the tab's session was ended with a transaction open.
   */
  async take(
    loginKey: string,
    tab: string,
    scopeKey: string,
    open: () => Promise<Session>,
  ): Promise<{ session: Session; done(transaction?: Transaction): void; discard(): void }> {
    const key = `${loginKey}${SEP}${tab}`
    this.evictIdle()
    let held = this.#held.get(key)
    // a read between runs is short: the run waits for it instead of being refused
    if (held?.reading !== undefined) {
      await held.reading
      held = this.#held.get(key)
    }
    if (held?.busy) throw new ConsoleBusyError()
    const expired = this.#expired.get(key)
    if (expired !== undefined) {
      this.#expired.delete(key)
      // a session the tab got since (it cannot have: it would have been told) is not in doubt
      if (held === undefined) throw new ConsoleExpiredError(expired.at, expired.idleMs)
    }
    if (held !== undefined && held.scopeKey !== scopeKey) {
      this.#held.delete(key)
      held.session.destroy()
      held = undefined
    }
    if (held === undefined) {
      const mine = [...this.#held].filter(([k]) => k.startsWith(`${loginKey}${SEP}`))
      const pending = this.#opening.get(loginKey) ?? 0
      // the tab that was quiet the longest makes room; one without a transaction before one with
      if (mine.length + pending >= this.#perLogin) {
        const idle = mine
          .filter(([, h]) => !h.busy)
          .sort(
            (a, b) =>
              Number(inTransaction(a[1].transaction)) - Number(inTransaction(b[1].transaction)) ||
              a[1].lastUsed - b[1].lastUsed,
          )[0]
        // every session of the login runs something, or is still being opened: no room
        if (idle === undefined) throw new ConsoleLimitError()
        this.#reap(idle[0], idle[1])
      }
      // the place is taken before the server is asked: requests sent together are counted together
      this.#opening.set(loginKey, pending + 1)
      let session: Session
      try {
        session = await open()
      } finally {
        const left = (this.#opening.get(loginKey) ?? 1) - 1
        if (left > 0) this.#opening.set(loginKey, left)
        else this.#opening.delete(loginKey)
      }
      held = { session, scopeKey, lastUsed: this.#now(), busy: false, transaction: null }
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
      done: (transaction = null) => {
        h.busy = false
        h.transaction = transaction
        h.lastUsed = this.#now()
      },
      discard: () => {
        if (this.#held.get(key) === h) this.#held.delete(key)
        h.session.destroy()
      },
    }
  }

  /**
   * The tab's session for a read between its runs (the names its editor completes: what a session
   * created or attached is seen by that session alone). Null when the tab holds none in this
   * scope or is running something: nothing is opened and nothing waits. `done` gives it back.
   */
  borrow(loginKey: string, tab: string, scopeKey: string): { session: Session; done(): void } | null {
    const held = this.#held.get(`${loginKey}${SEP}${tab}`)
    if (held === undefined || held.busy || held.scopeKey !== scopeKey || held.session.lost === true)
      return null
    held.busy = true
    let given: () => void = () => {}
    held.reading = new Promise<void>((resolve) => {
      given = resolve
    })
    return {
      session: held.session,
      done: () => {
        held.busy = false
        held.reading = undefined
        given()
      },
    }
  }

  /** The state of a tab's session. With `touch` an idle session counts as used now. */
  state(loginKey: string, tab: string, touch = false): ConsoleState {
    const key = `${loginKey}${SEP}${tab}`
    this.evictIdle()
    const held = this.#held.get(key)
    if (held === undefined) {
      return { alive: false, transaction: null, idleExpiresAt: null, expired: this.#expired.has(key) }
    }
    if (touch && !held.busy) held.lastUsed = this.#now()
    return {
      alive: true,
      transaction: held.transaction,
      // a running session does not expire; the limit counts from the end of its run
      idleExpiresAt: (held.busy ? this.#now() : held.lastUsed) + this.#limit(held),
      expired: false,
    }
  }

  /** Ends a tab's session, and what it is running. False when it holds none. */
  close(loginKey: string, tab: string): boolean {
    const key = `${loginKey}${SEP}${tab}`
    this.#expired.delete(key)
    // closing the connection alone leaves the statement running on the server
    void this.#running.get(key)?.cancel?.()
    const held = this.#held.get(key)
    if (held === undefined) return false
    this.#held.delete(key)
    held.session.destroy()
    return true
  }

  /** Marks what a tab or a named run is executing, until the returned function is called. */
  running(
    loginKey: string,
    name: string,
    target: SessionTarget,
    /** Stops the statement on the server: what ending the login or closing the tab calls. */
    cancel: (() => Promise<void>) | null = null,
  ): () => void {
    const key = `${loginKey}${SEP}${name}`
    const entry = { target, cancel }
    this.#running.set(key, entry)
    return () => {
      if (this.#running.get(key) === entry) this.#running.delete(key)
    }
  }

  /** The connection a tab or run is executing on; null when it runs nothing. */
  target(loginKey: string, name: string): SessionTarget | null {
    return this.#running.get(`${loginKey}${SEP}${name}`)?.target ?? null
  }

  /**
   * The end of a login: what it is running is cancelled on the server (a closed connection alone
   * leaves a statement running until it ends by itself), then its sessions are ended. Resolves
   * when the cancel requests were answered, or after `wait` milliseconds.
   */
  async dropLogin(loginKey: string, wait = 3000): Promise<void> {
    const cancels: Promise<void>[] = []
    for (const [key, entry] of this.#running) {
      if (key.startsWith(`${loginKey}${SEP}`) && entry.cancel !== null) cancels.push(entry.cancel())
    }
    if (cancels.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.allSettled(cancels),
        new Promise((done) => {
          timer = setTimeout(done, wait)
        }),
      ])
      clearTimeout(timer)
    }
    for (const [key, held] of [...this.#held]) {
      if (!key.startsWith(`${loginKey}${SEP}`)) continue
      this.#held.delete(key)
      held.session.destroy()
    }
    for (const key of [...this.#running.keys()]) {
      if (key.startsWith(`${loginKey}${SEP}`)) this.#running.delete(key)
    }
    for (const key of [...this.#expired.keys()]) {
      if (key.startsWith(`${loginKey}${SEP}`)) this.#expired.delete(key)
    }
  }

  evictIdle(now = this.#now()): void {
    for (const [key, held] of [...this.#held]) {
      if (held.busy || now - held.lastUsed <= this.#limit(held)) continue
      this.#reap(key, held)
    }
  }

  closeAll(): void {
    for (const held of this.#held.values()) held.session.destroy()
    this.#held.clear()
    this.#running.clear()
    this.#expired.clear()
  }

  /** How many sessions are held (tests). */
  get size(): number {
    return this.#held.size
  }
}
