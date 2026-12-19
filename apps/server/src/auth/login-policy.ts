import { createHash, createHmac } from 'node:crypto'
import type { Identity, LoginPolicy } from '@bettermyadmin/engine-api/server'
import { serviceId } from './identity/cloudflare-access.ts'

/**
 * Login policies for sign-on (docs/architecture/18-multi-engine.md#sign-on-across-engines): the
 * database login (name and password) of an identity on a server. No connection, no statements.
 */

/**
 * Fits a name to what the server's engine can store (the engine's `loginName`); throws when it
 * cannot. `shorten`: a name that is too long is shortened on every engine, also where the engine
 * refuses it by default (MySQL, MariaDB).
 */
export type LoginNamer = (
  name: string,
  server: { index: number; engine: string },
  opts?: { shorten?: boolean },
) => string

/** What both policies take about the name of the login. */
interface NamingOptions {
  /**
   * A name longer than the engine stores is shortened instead of refused: its start, `~` and eight
   * hexadecimal digits of a hash of the whole name, the same for the same identity. PostgreSQL and
   * SQL Server always shorten; MySQL (32 characters) and MariaDB (80) refuse unless this is set.
   */
  shortenNames?: boolean
  loginName?: LoginNamer
}
const named = (opts: NamingOptions, name: string, server: { index: number; engine: string }) =>
  opts.loginName === undefined
    ? name
    : opts.loginName(name, server, opts.shortenNames === true ? { shorten: true } : undefined)

/**
 * The password of the first sign-on module and of phpMyAdmin's signon script before it:
 * md5(subject . salt) in hexadecimal, its last characters replaced by `suffix` when there is one
 * (a suffix that satisfies a password policy the hexadecimal digits alone do not).
 */
export function derivePassword(subject: string, salt: string, suffix?: string): string {
  const hashed = createHash('md5').update(`${subject}${salt}`).digest('hex')
  return suffix === undefined || suffix === ''
    ? hashed
    : hashed.slice(0, hashed.length - suffix.length) + suffix
}

/** The login name of an identity: a person's email (the subject without one), `svc-<id>` for a service. */
export function legacyLoginName(identity: Identity): string {
  if (identity.kind === 'service') return `svc-${serviceId(identity.subject)}`
  return identity.email !== undefined && identity.email !== '' ? identity.email : identity.subject
}

export interface LegacyLoginPolicyOptions extends NamingOptions {
  /** SSO_SALT */
  salt: string
  /** PASSWORD_STATIC_SUFFIX */
  suffix?: string
  /** The host part of the accounts on engines that have one (SSO_USER_HOST). */
  host?: string
}

/**
 * The derivation in use since the phpMyAdmin days, unchanged so existing accounts keep their
 * passwords. MD5 with a shared salt is weak by today's measure: anyone with the salt and a subject
 * can compute the password. `hmacLoginPolicy` is the replacement; switching resets every password
 * at the next sign-on, which sign-on does anyway.
 */
export function legacyLoginPolicy(opts: LegacyLoginPolicyOptions): LoginPolicy {
  return {
    credentials(identity, server) {
      const name = legacyLoginName(identity)
      return {
        name: named(opts, name, server),
        password: derivePassword(identity.subject, opts.salt, opts.suffix),
        ...(opts.host !== undefined ? { host: opts.host } : {}),
      }
    },
  }
}

export interface HmacLoginPolicyOptions extends NamingOptions {
  /** At least 32 bytes of randomness; never the salt of the legacy policy. */
  secret: string
  /** Appended to the password, for a server-side password policy that wants a character class. */
  suffix?: string
  /** The login name of an identity. Default: as the legacy policy. */
  name?: (identity: Identity) => string
  host?: string
}

/**
 * HMAC-SHA-256 of the subject under a secret, per server: 43 base64url characters (256 bits). The
 * password of one server says nothing about another's.
 */
export function hmacLoginPolicy(opts: HmacLoginPolicyOptions): LoginPolicy {
  if (Buffer.byteLength(opts.secret, 'utf8') < 32)
    throw new Error('hmacLoginPolicy: the secret is shorter than 32 bytes')
  return {
    credentials(identity, server) {
      const name = (opts.name ?? legacyLoginName)(identity)
      const mac = createHmac('sha256', opts.secret)
        .update(`${server.index}\0${identity.subject}`, 'utf8')
        .digest('base64url')
      return {
        name: named(opts, name, server),
        password: mac + (opts.suffix ?? ''),
        ...(opts.host !== undefined ? { host: opts.host } : {}),
      }
    },
  }
}
