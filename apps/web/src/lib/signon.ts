/**
 * Where the browser signs on to a `signon` server that has no login in this session yet.
 *
 * The refusal of such a server (`error.signon` of `AUTH_REQUIRED`, `failure.signon` of the auth
 * state) says where its sign-on page is. Going there in place of asking is what makes choosing
 * another server silent for a person who is already identified.
 */
export interface SignonTarget {
  url: string
  /** The parameter that takes the address to come back to; null where the page returns by itself. */
  returnParam: string | null
}

/** The address to navigate to: the sign-on page, with the page to come back to where it takes one. */
export function signonAddress(target: SignonTarget, back: string): string {
  if (target.returnParam === null) return target.url
  const hashAt = target.url.indexOf('#')
  const base = hashAt === -1 ? target.url : target.url.slice(0, hashAt)
  const hash = hashAt === -1 ? '' : target.url.slice(hashAt)
  const sep = base.includes('?') ? '&' : '?'
  return `${base}${sep}${encodeURIComponent(target.returnParam)}=${encodeURIComponent(back)}${hash}`
}

const KEY = 'bma_signon_redirect'
/** Twice within this time for one address means the sign-on page sends the browser back unsigned. */
const LOOP_MS = 10_000

interface Env {
  now: () => number
  read: () => string | null
  write: (v: string) => void
  back: () => string
  assign: (url: string) => void
}

const browser = (): Env => ({
  now: () => Date.now(),
  read: () => {
    try {
      return sessionStorage.getItem(KEY)
    } catch {
      return null
    }
  },
  write: (v) => {
    try {
      sessionStorage.setItem(KEY, v)
    } catch {
      // without storage the guard is off; the server's page still ends a loop with its own answer
    }
  },
  back: () => window.location.pathname + window.location.search,
  assign: (url) => window.location.assign(url),
})

/**
 * Goes to the sign-on page once. False when it did not: the same address was tried a moment ago,
 * so nothing identifies this browser and the caller shows what it showed before.
 */
export function goToSignon(target: SignonTarget, env: Env = browser()): boolean {
  const back = env.back()
  const mark = `${target.url}\n${back}`
  const now = env.now()
  const last = env.read()
  if (last !== null) {
    const at = Number(last.slice(0, last.indexOf('\n')))
    if (last.slice(last.indexOf('\n') + 1) === mark && now - at < LOOP_MS) return false
  }
  env.write(`${now}\n${mark}`)
  env.assign(signonAddress(target, back))
  return true
}
