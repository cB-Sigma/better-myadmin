import type { AccessDecision, AccessGate, Identity } from '@bettermyadmin/engine-api/server'
import type { Fetcher } from './identity/types.ts'

/**
 * Access gates to compose (docs/architecture/18-multi-engine.md#sign-on-across-engines): whether
 * an identity a source vouches for may sign on to a server now. A gate answers
 * `{ allow: true, until? }` or `{ allow: false, pending?, message? }`; these cover the common
 * rules, so a site's module holds configuration and no checks of its own.
 *
 *   gate: gates.allOf(
 *     gates.allowEmailDomains(['example.com']),
 *     gates.allowGroups(['dba', 'developers']),
 *     gates.httpGate({ url: 'https://access.internal/decide', token: '…' }),
 *   )
 *
 * An allow-list admits its members and nobody else: a list of groups or of email domains refuses
 * a machine client, a list of clients refuses a person. To admit both kinds, say so with `anyOf`:
 *
 *   gate: gates.anyOf(
 *     gates.allOf(gates.allowEmailDomains(['example.com']), gates.allowGroups(['dba'])),   // people
 *     gates.allowClients(['reporting-job']),                                               // clients
 *   )
 *
 * A list that should leave the other kind to the gates beside it in an `allOf` is told so with
 * `{ services: 'allow' }` (lists of people) or `{ people: 'allow' }` (`allowClients`). A list
 * that is only about the identities of some sources names them with `{ sources: ['oidc'] }`.
 */

const ALLOW: AccessDecision = { allow: true }
const lower = (list: readonly string[]) => new Set(list.map((v) => v.trim().toLowerCase()))
const NOT_FOR_CLIENTS = 'Machine clients may not sign on here.'
/** Whether a list with these options leaves the identity to other gates. */
const unjudged = (opts: AllowListOptions, identity: Identity) =>
  opts.sources !== undefined && !opts.sources.includes(identity.source)
const NOT_FOR_PEOPLE = 'Only listed machine clients may sign on here.'

export interface AllowListOptions {
  /** Shown to an identity the list does not hold. */
  message?: string
  /**
   * The identity sources (by their id: 'oidc', 'cloudflare-access', …) whose identities this list
   * judges. An identity of another source passes this gate unjudged: for a provider that sends no
   * groups, say, beside one that does. Default: identities of every source are judged.
   */
  sources?: readonly string[]
}

export interface PeopleListOptions extends AllowListOptions {
  /**
   * What the list answers for a machine client. Default 'refuse': the list admits its members
   * only. 'allow': the client passes this gate and is judged by the others of an `allOf`.
   */
  services?: 'refuse' | 'allow'
}

export interface ClientListOptions extends AllowListOptions {
  /**
   * What the list answers for a person. Default 'refuse'. 'allow': the person passes this gate
   * and is judged by the others of an `allOf`.
   */
  people?: 'refuse' | 'allow'
}

/** People of one of the groups. A machine client is refused unless `services: 'allow'`. */
export function allowGroups(groups: readonly string[], opts: PeopleListOptions = {}): AccessGate {
  const wanted = new Set(groups)
  return (identity) => {
    if (unjudged(opts, identity)) return ALLOW
    if (identity.kind !== 'person')
      return opts.services === 'allow' ? ALLOW : { allow: false, message: opts.message ?? NOT_FOR_CLIENTS }
    return (identity.groups ?? []).some((g) => wanted.has(g))
      ? ALLOW
      : { allow: false, message: opts.message ?? 'You are in none of the groups that may sign on here.' }
  }
}

/**
 * People with an email address of one of the domains. A machine client is refused unless
 * `services: 'allow'`.
 */
export function allowEmailDomains(domains: readonly string[], opts: PeopleListOptions = {}): AccessGate {
  const wanted = lower(domains)
  return (identity) => {
    if (unjudged(opts, identity)) return ALLOW
    if (identity.kind !== 'person')
      return opts.services === 'allow' ? ALLOW : { allow: false, message: opts.message ?? NOT_FOR_CLIENTS }
    const email = identity.email ?? ''
    const at = email.lastIndexOf('@')
    return at > 0 && wanted.has(email.slice(at + 1).toLowerCase())
      ? ALLOW
      : {
          allow: false,
          message: opts.message ?? 'Your email address is not of an organisation that may sign on here.',
        }
  }
}

/**
 * Machine clients listed by their subject (`*`: any client). A person is refused unless
 * `people: 'allow'`.
 */
export function allowClients(clients: readonly string[], opts: ClientListOptions = {}): AccessGate {
  const wanted = new Set(clients)
  const any = wanted.has('*')
  return (identity) => {
    if (unjudged(opts, identity)) return ALLOW
    if (identity.kind !== 'service')
      return opts.people === 'allow' ? ALLOW : { allow: false, message: opts.message ?? NOT_FOR_PEOPLE }
    return any || wanted.has(identity.subject)
      ? ALLOW
      : { allow: false, message: opts.message ?? 'This client is not one that may sign on here.' }
  }
}

/**
 * Every gate must allow: the first that does not decides. The grant ends at the earliest `until`.
 * Without gates, everybody is allowed.
 */
export function allOf(...gates: AccessGate[]): AccessGate {
  return async (identity, server) => {
    let until: Date | undefined
    for (const gate of gates) {
      const d = await gate(identity, server)
      if (!d.allow) return d
      if (d.until !== undefined && (until === undefined || d.until.getTime() < until.getTime()))
        until = d.until
    }
    return until === undefined ? ALLOW : { allow: true, until }
  }
}

/**
 * One gate that allows is enough, and its `until` is the grant's. When none does, the answer is
 * the first that waits for an approval, else the first refusal. Without gates, nobody is allowed.
 */
export function anyOf(...gates: AccessGate[]): AccessGate {
  return async (identity, server) => {
    let pending: AccessDecision | undefined
    let refused: AccessDecision | undefined
    for (const gate of gates) {
      const d = await gate(identity, server)
      if (d.allow) return d
      if (d.pending === true) pending ??= d
      else refused ??= d
    }
    return pending ?? refused ?? { allow: false }
  }
}

export interface HttpGateOptions {
  /** The service that decides. */
  url: string
  /** Sent as `Authorization: Bearer`. */
  token?: string
  /** Default 5000. */
  timeoutMs?: number
  /**
   * What happens when the service cannot be asked (unreachable, an error status, an answer that
   * is not understood). Default false: nobody signs on. true: everybody the sources identify
   * does, without a time limit, so a service that is down no longer protects anything.
   */
  failOpen?: boolean
  /** Shown when the service cannot be asked and the gate stays closed. */
  message?: string
  fetch?: Fetcher
  now?: () => number
  /** Told why the service could not be asked. Default: a line on the server's error log. */
  onError?: (why: string) => void
}

/**
 * A gate that asks a service of yours (timed access, approvals):
 *
 *   POST url   (Authorization: Bearer <token> when set)
 *   { "identity": { "subject", "email", "displayName", "groups", "kind", "source", "verified" },
 *     "server":   { "index", "name", "engine" } }
 *   → { "allow": true, "until": "2026-12-11T18:00:00Z" }     until is optional (ISO 8601, or seconds
 *                                                             since the epoch): the sign-on ends then
 *   → { "allow": false, "pending": true, "message": "…" }    pending and message are optional
 *
 * A clear refusal is a refusal whatever `failOpen` says; that switch is only about a service that
 * gave no answer.
 */
export function httpGate(opts: HttpGateOptions): AccessGate {
  if (opts.url === '') throw new Error('httpGate: url is empty')
  const fetcher = opts.fetch ?? (fetch as Fetcher)
  const now = opts.now ?? Date.now
  const timeoutMs = opts.timeoutMs ?? 5000
  const report =
    opts.onError ?? ((why: string) => console.error(`[signon] the access service gave no decision: ${why}`))
  const unanswered = (why: string): AccessDecision => {
    report(why)
    return opts.failOpen === true
      ? ALLOW
      : {
          allow: false,
          message:
            opts.message ?? 'The access service could not be asked whether you may sign on. Try again later.',
        }
  }
  return async (identity: Identity, server) => {
    let body: unknown
    try {
      const r = await fetcher(opts.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(opts.token !== undefined && opts.token !== '' ? { Authorization: `Bearer ${opts.token}` } : {}),
        },
        body: JSON.stringify({
          identity: {
            subject: identity.subject,
            email: identity.email ?? null,
            displayName: identity.displayName ?? null,
            groups: identity.groups ?? [],
            kind: identity.kind,
            source: identity.source,
            verified: identity.verified,
          },
          server: { index: server.index, name: server.name, engine: server.engine },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!r.ok) return unanswered(`HTTP ${r.status}`)
      body = await r.json()
    } catch (e) {
      return unanswered(e instanceof Error ? e.message : String(e))
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body))
      return unanswered('the answer is not an object')
    const answer = body as { allow?: unknown; pending?: unknown; message?: unknown; until?: unknown }
    if (answer.allow === false) {
      return {
        allow: false,
        ...(answer.pending === true ? { pending: true } : {}),
        ...(typeof answer.message === 'string' && answer.message !== ''
          ? { message: answer.message.slice(0, 500) }
          : {}),
      }
    }
    if (answer.allow !== true) return unanswered('the answer has no "allow"')
    if (answer.until === undefined || answer.until === null) return ALLOW
    const until =
      typeof answer.until === 'number'
        ? new Date(answer.until * 1000)
        : typeof answer.until === 'string'
          ? new Date(answer.until)
          : new Date(Number.NaN)
    if (Number.isNaN(until.getTime())) return unanswered('"until" is not a time')
    if (until.getTime() <= now()) return { allow: false, message: 'Your access to this server has ended.' }
    return { allow: true, until }
  }
}

/** The gates as the sign-on helper hands them to a module (`ctx.signon.gates`). */
export const gates = { allowGroups, allowEmailDomains, allowClients, allOf, anyOf, httpGate }
export type Gates = typeof gates
