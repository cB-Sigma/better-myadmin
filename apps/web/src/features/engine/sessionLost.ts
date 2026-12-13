import type { EngineExecuteResponse } from '@bettermyadmin/contracts'
import { ApiError } from '../../lib/api.ts'

/** What the query page says after the connection of its session broke. */
export interface SessionLost {
  /** A transaction was open on the session: the server rolled it back. */
  transaction: boolean
  /** The server ended the session because the page ran nothing for too long; absent: the connection broke. */
  idle?: true
  /**
   * The session did not break: it was ended to stop the statement the page was running, on an
   * engine that can stop a statement no other way (`ServerScope.neutral.cancelEndsSession`).
   */
  cancelled?: true
}

/**
 * Whether an answer of execute, or the error it ended with, says that the page's session is gone
 * (`sessionLost` of EngineExecuteResponse and of the error envelope). Null when the session lives.
 */
export function sessionLostOf(answer: EngineExecuteResponse | unknown): SessionLost | null {
  // the session was ended for being idle with a transaction open (409, told once)
  if (answer instanceof ApiError && answer.envelope.code === 'CONSOLE_EXPIRED')
    return { transaction: answer.envelope.transactionRolledBack !== false, idle: true }
  const carrier: unknown = answer instanceof ApiError ? answer.envelope : answer
  if (typeof carrier !== 'object' || carrier === null) return null
  const { sessionLost, transactionLost, sessionLostBy } = carrier as {
    sessionLost?: unknown
    transactionLost?: unknown
    sessionLostBy?: unknown
  }
  if (sessionLost !== true) return null
  return { transaction: transactionLost === true, ...(sessionLostBy === 'cancel' ? { cancelled: true } : {}) }
}

/** The idle limits of a console tab's session, in seconds (`ServerScope.neutral.console`). */
export interface ConsoleLimits {
  idleTimeout: number
  transactionIdleTimeout: number
}

/**
 * How often a visible page with a transaction open tells the server it is still there: a third of
 * the shorter limit, so two calls may be lost before the session is; never under five seconds.
 */
export function keepAliveEvery(limits: ConsoleLimits | null | undefined): number | null {
  if (limits === null || limits === undefined) return null
  const shortest = Math.min(limits.idleTimeout, limits.transactionIdleTimeout)
  if (!(shortest > 0)) return null
  return Math.max(5_000, Math.floor((shortest * 1000) / 3))
}

/** Whether the page holds something the server would roll back with the session. */
export const holdsTransaction = (transaction: 'idle' | 'open' | 'failed' | null): boolean =>
  transaction === 'open' || transaction === 'failed'

/** From when the end of the session is shown: the last two minutes, or the last quarter of a short limit. */
export function warnWithin(limits: ConsoleLimits | null | undefined): number {
  const limit = limits?.transactionIdleTimeout ?? 0
  return limit > 0 ? Math.min(120, Math.max(10, Math.floor(limit / 4))) : 120
}

/**
 * The seconds left before the session ends and its transaction is rolled back, when that is near
 * enough to say; null otherwise (nothing open, no limit told, or far away).
 */
export function secondsLeft(
  idleExpiresAt: string | null | undefined,
  transaction: 'idle' | 'open' | 'failed' | null,
  now: number,
  within: number,
): number | null {
  if (!holdsTransaction(transaction) || idleExpiresAt == null) return null
  const at = Date.parse(idleExpiresAt)
  if (Number.isNaN(at)) return null
  const left = Math.ceil((at - now) / 1000)
  return left <= within ? Math.max(0, left) : null
}

/** `1:05` for 65 seconds. */
export const clock = (seconds: number): string =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
