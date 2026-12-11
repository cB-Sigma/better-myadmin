import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import saslprep from '@mongodb-js/saslprep'

/**
 * Password verifiers as PostgreSQL stores them in `pg_authid.rolpassword`, computed here so that
 * the clear text of a password is never part of a statement: not sent, not in the server's log,
 * not in the statement log of the application.
 */

export const SCRAM_ITERATIONS = 4096

/**
 * The password as the server prepares it before hashing (`pg_saslprep`): SASLprep (RFC 4013), and
 * when the password is not valid for it (a prohibited or unassigned code point, a broken
 * bidirectional string) the password as it is. The server does the same on both ends of
 * SCRAM, so a verifier made from this text is the one it would have made itself.
 */
export function preparePassword(password: string): string {
  try {
    return saslprep(password)
  } catch {
    return password
  }
}

/** SCRAM-SHA-256 (RFC 5802, RFC 7677) keys of a password. */
export function scramKeys(
  password: string,
  salt: Buffer,
  iterations: number,
): { storedKey: Buffer; serverKey: Buffer } {
  const salted = pbkdf2Sync(Buffer.from(preparePassword(password), 'utf8'), salt, iterations, 32, 'sha256')
  const clientKey = createHmac('sha256', salted).update('Client Key').digest()
  return {
    storedKey: createHash('sha256').update(clientKey).digest(),
    serverKey: createHmac('sha256', salted).update('Server Key').digest(),
  }
}

/** `SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>` */
export function scramVerifier(
  password: string,
  salt: Buffer = randomBytes(16),
  iterations = SCRAM_ITERATIONS,
): string {
  const { storedKey, serverKey } = scramKeys(password, salt, iterations)
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`
}

/** `md5<hex>` of the password and the role name, for a server whose `password_encryption` is md5. */
export function md5Verifier(password: string, role: string): string {
  return `md5${createHash('md5').update(password, 'utf8').update(role, 'utf8').digest('hex')}`
}

/**
 * What is written after PASSWORD for a role: always a verifier, in the form the server's
 * `password_encryption` stores. Throws a RangeError for a password no role can have.
 */
export function passwordVerifier(password: string, role: string, encryption: string): string {
  if (password === '') throw new RangeError('A password cannot be empty')
  if (password.includes('\0')) throw new RangeError('A password cannot contain a NUL character')
  return encryption === 'md5' ? md5Verifier(password, role) : scramVerifier(password)
}
