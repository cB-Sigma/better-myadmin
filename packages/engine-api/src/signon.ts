import type { EngineId } from './errors.ts'
import type { ServerIdentity, Session } from './ports.ts'

/**
 * Sign-on across engines (docs/architecture/18-multi-engine.md#sign-on-across-engines):
 *
 *   IdentitySource → LoginPolicy → engine LoginProvisioner (ensureLogin) → sign-on cookie / agent credentials
 *
 * Who the user is and how a database login is made for them are separate, replaceable steps.
 */

// ── Provisioning: the engine's part ────────────────────────────────────────────────────────────

export interface ProvisionLogin {
  name: string
  password: string
  /** The host part, for engines with `accounts.hosts`; ignored by the others. */
  host?: string
}

/** How `loginName` treats a name that is too long (revision 7). */
export interface LoginNameOptions {
  /** Shorten it deterministically instead of refusing it. */
  shorten?: boolean
}

export interface EnsureLoginResult {
  created: boolean
  /** False only when the engine could read the stored password and it already matches. */
  passwordChanged: boolean
  /** The same in one word: 'unchanged' is an existing login whose password was left as it was. */
  outcome: 'created' | 'updated' | 'unchanged'
}

export interface LockLoginResult {
  /** False when the login was already locked. True when the engine cannot tell. */
  changed: boolean
  /**
   * Connections of the login that the engine ended; null when it ended none because it cannot or
   * may not (they are then the caller's to end: `connector.dropLogin`).
   */
  terminated: number | null
}

/**
 * The engine's `provisioning` feature port. Every method runs on a session of an account allowed to
 * create logins and throws when the engine refuses (a name it cannot store, a login it will not
 * touch, a login that does not exist) or the server does.
 */
export interface LoginProvisioner {
  /**
   * Makes sure a login with this name and password exists, with no privileges beyond the engine's
   * defaults for a new login.
   */
  ensureLogin(admin: Session, login: ProvisionLogin): Promise<EnsureLoginResult>
  /**
   * The name the engine can store for an identity (length and character limits), or why it cannot.
   * There is no connection here: `server` is what the caller knows of the server from an earlier
   * session, and without it the limits are those every flavour of the engine accepts.
   *
   * A name that is too long is refused or shortened as the engine does by default. `shorten`
   * (revision 7) asks an engine that refuses to shorten instead, the same way for the same
   * identity, so that two long identities with a common start stay apart. An engine that always
   * shortens, or has no limit, ignores it. Characters the engine cannot store are refused either way.
   */
  loginName(
    identity: string,
    server?: Pick<ServerIdentity, 'flavor'>,
    opts?: LoginNameOptions,
  ): { name: string } | { error: string }
  /**
   * Stops the login from connecting, without dropping it or what it owns: how a timed access grant
   * ends. `host` is for engines with `accounts.hosts`.
   */
  lockLogin(admin: Session, name: string, host?: string): Promise<LockLoginResult>
  /** Lets a locked login connect again. `ensureLogin` does not unlock. */
  unlockLogin(admin: Session, name: string, host?: string): Promise<{ changed: boolean }>
}

/** What a sign-on page and the agent-credentials hook receive, so they contain no statements of their own. */
export interface SignonProvisioning {
  /** The sign-on servers this page serves. */
  servers: readonly { index: number; name: string; engine: EngineId; canProvision: boolean }[]
  /**
   * Connects to `server` (its configured host, port and TLS settings) as `admin`, ensures the login
   * and disconnects. Throws when the engine has no provisioner.
   */
  ensureLogin(req: {
    server?: number
    admin: { user: string; password: string }
    login: ProvisionLogin
  }): Promise<EnsureLoginResult>
  /** Throws when the engine cannot store a name for the identity. */
  loginName(identity: string, server?: number, opts?: LoginNameOptions): string
}

// ── Identity: who the request is from ──────────────────────────────────────────────────────────

export interface Identity {
  /** Stable, unique id within the source. The password derivation and service names are built on it. */
  subject: string
  email?: string
  displayName?: string
  groups?: readonly string[]
  kind: 'person' | 'service'
  /** true: the source checked a signature. false: the values are only as good as the network path. */
  verified: boolean
  /** The id of the source that produced it. */
  source: string
}

/**
 * What a source throws for a credential of its kind that is present and not valid (a forged token,
 * a header from a peer that is not the proxy). Nothing else is asked after it: a bad credential
 * must not fall through to a weaker source.
 */
export class IdentityRejected extends Error {
  /** The id of the source that refused. */
  readonly source: string
  constructor(source: string, message: string) {
    super(message)
    this.name = 'IdentityRejected'
    this.source = source
  }
}

/** What a source is told about a request. */
export interface IdentifyContext {
  /** The client address after TrustedProxies. */
  clientIp: string
  /**
   * The address of the socket: the reverse proxy when there is one. A source that trusts a header
   * checks this one, not the forwarded client. Absent when the caller has no socket to name.
   */
  peerIp?: string
}

export interface CallbackResult {
  identity: Identity
  returnTo: string
  /** Set-Cookie values the response must carry (the source's state cookie being cleared). */
  setCookies?: readonly string[]
}

export interface IdentitySource {
  readonly id: string
  /**
   * The identity a request carries. Null: this source has nothing to say about the request (it
   * carries no credential of its kind), and the next source is asked. Throws `IdentityRejected`:
   * the request carries one and it is refused, and no other source is asked.
   */
  identify(request: Request, ctx: IdentifyContext): Promise<Identity | null>
  /** Interactive sources: where to send a browser that has no identity yet, and the way back. */
  loginRedirect?(request: Request, returnTo: string): Promise<Response>
  /** Throws `IdentityRejected` when the answer of the login page does not check out. */
  handleCallback?(request: Request): Promise<CallbackResult | Response>
  /** Where "log out" should also end the session at the source. */
  readonly logoutUrl?: string
}

// ── Access: whether the identity may sign on now ───────────────────────────────────────────────

/**
 * `until` caps the sign-on: nothing made for it outlives that moment. Not allowed is either a
 * refusal or, with `pending`, a request that waits for an approval.
 */
export type AccessDecision =
  | { allow: true; until?: Date }
  | { allow: false; pending?: boolean; message?: string }

/** Asked on every sign-on, before a login is made or changed. Where grants live is its business. */
export type AccessGate = (
  identity: Identity,
  server: { index: number; name: string; engine: EngineId },
) => AccessDecision | Promise<AccessDecision>

export interface LoginPolicy {
  /** The database login of an identity on a server: name (through the engine's `loginName`) and password. */
  credentials(
    identity: Identity,
    server: { index: number; engine: EngineId },
  ): { name: string; password: string; host?: string }
}

/** The configuration of one sign-on: the steps before the engine's provisioner. */
export interface SignonPipeline {
  /** One source, or several asked in order. */
  sources: IdentitySource | readonly IdentitySource[]
  /** Default: everybody a source identifies is let in. */
  gate?: AccessGate
  policy: LoginPolicy
  /** Skip identities no signature vouches for. */
  requireVerified?: boolean
}

/**
 * The first identity any source reports, in the configured order, so two sources can run side by
 * side during a migration. With `requireVerified`, unverified identities are skipped. A source
 * that throws `IdentityRejected` ends the search.
 */
export async function identify(
  sources: readonly IdentitySource[],
  request: Request,
  ctx: IdentifyContext,
  opts: { requireVerified?: boolean } = {},
): Promise<Identity | null> {
  for (const source of sources) {
    const identity = await source.identify(request, ctx)
    if (identity === null) continue
    if (opts.requireVerified === true && !identity.verified) continue
    return identity
  }
  return null
}
