import { createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { ServerConfig } from '@bettermyadmin/config'
import type { PoolOptions } from 'mysql2/promise'
import type { MysqlErrorShape } from '../errors.ts'

/**
 * The server's RSA public key in a login with `caching_sha2_password` (MySQL 8's default plugin)
 * or `sha256_password`.
 *
 * On a connection that nobody can read (TLS, a socket) the password is sent as it is. On any other,
 * the server asks for "full authentication" whenever it has no cached entry for the account (the
 * first login after a restart, after FLUSH PRIVILEGES or a changed password): the client encrypts
 * the password with the server's RSA public key. Where that key comes from is the question:
 *
 *  - `server_public_key` names it: nothing is asked from the server.
 *  - otherwise it is asked from the server over the same connection, as mysqlnd does for
 *    phpMyAdmin. Whoever can change what passes on that connection can answer with a key of their
 *    own and read the password: `allow_public_key_retrieval: false` refuses to ask, and the login
 *    fails with `PublicKeyError` instead.
 *
 * The driver's own default is to refuse; these options are always given, so the configuration
 * decides.
 */
export function publicKeyOptions(
  server: Pick<ServerConfig, 'server_public_key' | 'allow_public_key_retrieval'>,
): Pick<PoolOptions, 'serverPublicKey' | 'allowPublicKeyRetrieval'> {
  const named = server.server_public_key ?? ''
  if (named !== '') return { serverPublicKey: readPublicKey(named), allowPublicKeyRetrieval: false }
  return { allowPublicKeyRetrieval: server.allow_public_key_retrieval !== false }
}

/** CR_AUTH_PLUGIN_ERR: the number libmysqlclient and mysqlnd give an authentication plugin's refusal */
export const CR_AUTH_PLUGIN_ERR = 2061

/**
 * The login could not be made for want of the server's public key. It has the shape of a driver
 * error (a client error number, like 2002 for a host that does not answer), so the login page and
 * the control link show it as they show any connection error.
 */
export class PublicKeyError extends Error implements MysqlErrorShape {
  readonly errno = CR_AUTH_PLUGIN_ERR
  readonly sqlState = 'HY000'
  readonly code = 'CR_AUTH_PLUGIN_ERR'
  readonly sqlMessage: string
  readonly fatal = true

  constructor(message: string) {
    super(message)
    this.name = 'PublicKeyError'
    this.sqlMessage = message
  }
}

/**
 * `server_public_key`: a PEM file, or the PEM itself. A key that cannot be read fails the
 * connection: falling back to the server's answer would undo what naming the key is for.
 */
export function readPublicKey(value: string): string {
  let pem = value
  if (!value.includes('-----BEGIN')) {
    try {
      pem = readFileSync(value, 'utf8')
    } catch (e) {
      throw new PublicKeyError(
        `The server's RSA public key (server_public_key) cannot be read: ${(e as Error).message}`,
      )
    }
  }
  // the reason only: never the content of what was read
  const unusable = (reason: string) =>
    new PublicKeyError(`The server's RSA public key (server_public_key) cannot be used: ${reason}`)
  let type: string | undefined
  try {
    type = createPublicKey(pem).asymmetricKeyType
  } catch {
    throw unusable('it is not a key in PEM format')
  }
  if (type !== 'rsa') throw unusable('it is not an RSA key')
  return pem
}

/** The driver's refusal to ask the server for its key, in the words of the settings that decide it. */
export function connectError(e: unknown): unknown {
  if ((e as { code?: unknown } | null)?.code !== 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') return e
  const plugin = /using (\w+),/.exec((e as Error).message ?? '')?.[1] ?? 'caching_sha2_password'
  return new PublicKeyError(
    `Authentication plugin '${plugin}' reported error: Authentication requires secure connection. The password can only be sent encrypted with the server's RSA public key, and asking the server for that key over a connection without TLS is forbidden for this server (allow_public_key_retrieval). Connect with TLS (ssl), or name the server's public key (server_public_key).`,
  )
}

/** A connection attempt whose failure is `connectError`'s. */
export async function connecting<T>(attempt: Promise<T>): Promise<T> {
  try {
    return await attempt
  } catch (e) {
    throw connectError(e)
  }
}
