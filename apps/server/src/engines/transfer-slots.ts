/**
 * How many transfers (a download, an import) run at once: each holds a connection of its own to
 * the database server for as long as its statements run, so a login gets a few and the process a
 * bounded number. A transfer over the limit is refused, not queued: the person sees why.
 */
export class TransferSlots {
  readonly #perLogin: number
  readonly #total: number
  readonly #held = new Map<string, number>()
  #all = 0

  constructor(perLogin = 4, total = 32) {
    this.#perLogin = perLogin
    this.#total = total
  }

  /** A place for one transfer of the login: the function that gives it back, or null when there is none. */
  take(loginKey: string): (() => void) | null {
    const mine = this.#held.get(loginKey) ?? 0
    if (mine >= this.#perLogin || this.#all >= this.#total) return null
    this.#held.set(loginKey, mine + 1)
    this.#all += 1
    let given = false
    return () => {
      if (given) return
      given = true
      this.#all -= 1
      const left = (this.#held.get(loginKey) ?? 1) - 1
      if (left > 0) this.#held.set(loginKey, left)
      else this.#held.delete(loginKey)
    }
  }

  /** How many are running (tests). */
  get size(): number {
    return this.#all
  }
}
