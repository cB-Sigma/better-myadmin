import { describe, expect, it } from 'vitest'
import { REDACTED_LITERAL, redactBatchSecrets } from '../src/index.ts'

describe('redactBatchSecrets', () => {
  it('replaces the password of a login', () => {
    expect(redactBatchSecrets("CREATE LOGIN app WITH PASSWORD = 'S3cret''!', CHECK_POLICY = OFF")).toBe(
      `CREATE LOGIN app WITH PASSWORD = ${REDACTED_LITERAL}, CHECK_POLICY = OFF`,
    )
    expect(redactBatchSecrets("ALTER LOGIN app WITH PASSWORD=N'new' OLD_PASSWORD = 'old'")).toBe(
      `ALTER LOGIN app WITH PASSWORD=${REDACTED_LITERAL} OLD_PASSWORD = ${REDACTED_LITERAL}`,
    )
  })

  it('replaces a hashed password and the secret of a credential', () => {
    expect(redactBatchSecrets('CREATE LOGIN app WITH PASSWORD = 0x0200AB HASHED')).toBe(
      `CREATE LOGIN app WITH PASSWORD = ${REDACTED_LITERAL} HASHED`,
    )
    expect(redactBatchSecrets("CREATE CREDENTIAL c WITH IDENTITY = 'me', SECRET = 'key'")).toBe(
      `CREATE CREDENTIAL c WITH IDENTITY = 'me', SECRET = ${REDACTED_LITERAL}`,
    )
    expect(redactBatchSecrets("CREATE MASTER KEY ENCRYPTION BY PASSWORD = 'pw'")).toBe(
      `CREATE MASTER KEY ENCRYPTION BY PASSWORD = ${REDACTED_LITERAL}`,
    )
  })

  it('returns the same text when there is no secret', () => {
    for (const text of [
      'SELECT 1',
      "SELECT 'PASSWORD = ''x'''",
      'SELECT password FROM users',
      "SELECT * FROM t WHERE [password] = 'x'",
      "-- PASSWORD = 'x'",
    ]) {
      expect(redactBatchSecrets(text)).toBe(text)
    }
  })
})
