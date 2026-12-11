import { describe, expect, it } from 'vitest'
import { redactSecrets } from '../src/redact.ts'

describe('redactSecrets', () => {
  it.each([
    ["CREATE ROLE r PASSWORD 'secret'", "CREATE ROLE r PASSWORD '********'"],
    [
      "alter role r with encrypted password\n  'se''cret' valid until 'infinity'",
      "alter role r with encrypted password\n  '********' valid until 'infinity'",
    ],
    ['ALTER USER u PASSWORD $x$secret$x$', "ALTER USER u PASSWORD '********'"],
    ["ALTER ROLE r PASSWORD /* new */ E'se\\'cret'", "ALTER ROLE r PASSWORD /* new */ '********'"],
    [
      "CREATE USER MAPPING FOR u SERVER s OPTIONS (user 'bob', password 'secret')",
      "CREATE USER MAPPING FOR u SERVER s OPTIONS (user 'bob', password '********')",
    ],
    [
      `ALTER SERVER s OPTIONS (SET "sslpassword" 'k', passfile '/x')`,
      `ALTER SERVER s OPTIONS (SET "sslpassword" '********', passfile '********')`,
    ],
    [
      "CREATE SUBSCRIPTION s CONNECTION 'host=h password=secret dbname=d' PUBLICATION p",
      "CREATE SUBSCRIPTION s CONNECTION 'host=h password=******** dbname=d' PUBLICATION p",
    ],
    [
      "SELECT dblink_connect('host=h password=''a b'' user=u'); SELECT 'password'",
      "SELECT dblink_connect('host=h password=******** user=u'); SELECT 'password'",
    ],
    ["SET password_encryption = 'scram-sha-256'", "SET password_encryption = 'scram-sha-256'"],
  ])('%s', (text, expected) => {
    expect(redactSecrets(text)).toBe(expected)
  })

  it('leaves what holds no secret as it is', () => {
    for (const text of [
      'ALTER ROLE r PASSWORD NULL',
      "SELECT password FROM users WHERE name = 'x'",
      "SELECT 'the password is long', password, 'x' FROM t",
      "COMMENT ON COLUMN t.password IS 'hashed'",
      'select 1',
    ]) {
      expect(redactSecrets(text)).toBe(text)
    }
  })
})
