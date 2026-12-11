import type { EngineExecuteResponse } from '@bettermyadmin/contracts'
import { ApiError } from '../../lib/api.ts'

/** What the query page says after the connection of its session broke. */
export interface SessionLost {
  /** A transaction was open on the session: the server rolled it back. */
  transaction: boolean
}

/**
 * Whether an answer of execute, or the error it ended with, says that the page's session is gone
 * (`sessionLost` of EngineExecuteResponse and of the error envelope). Null when the session lives.
 */
export function sessionLostOf(answer: EngineExecuteResponse | unknown): SessionLost | null {
  const carrier: unknown = answer instanceof ApiError ? answer.envelope : answer
  if (typeof carrier !== 'object' || carrier === null) return null
  const { sessionLost, transactionLost } = carrier as { sessionLost?: unknown; transactionLost?: unknown }
  if (sessionLost !== true) return null
  return { transaction: transactionLost === true }
}
