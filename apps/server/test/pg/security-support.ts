import { connect } from '../../../../tests/pg/support/client.ts'

/**
 * Helpers of the security review suites (docs/architecture/21-neutral-api-security-review.md).
 */

/** Several statements as the superuser on one connection, outside the application. */
export async function setup(statements: readonly string[], database?: string): Promise<void> {
  const client = await connect(database !== undefined ? { database } : {})
  try {
    for (const text of statements) await client.query(text)
  } finally {
    await client.end()
  }
}

/** Whether a text has a control character (C0 or DEL). */
export const hasControl = (text: string): boolean =>
  [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
