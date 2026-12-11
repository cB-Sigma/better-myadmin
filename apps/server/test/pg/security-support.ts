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
