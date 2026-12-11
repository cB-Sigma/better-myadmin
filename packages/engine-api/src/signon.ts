import type { EngineId } from './errors.ts'
import type { Session } from './ports.ts'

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

export interface LoginProvisioner {
  /**
   * Makes sure a login with this name and password exists, with no privileges beyond the engine's
   * defaults for a new login. Runs on a session of an account allowed to create logins.
   */
  ensureLogin(admin: Session, login: ProvisionLogin): Promise<{ created: boolean; passwordChanged: boolean }>
  /** The name the engine can store for an identity (length and character limits), or why it cannot. */
  loginName(identity: string): { name: string } | { error: string }
  /**
   * Stops the login from connecting, without dropping it or what it owns: how a timed access grant
   * ends. Connections that are already open are the caller's to end. `existed` false: no such login.
   */
  lockLogin(admin: Session, login: Pick<ProvisionLogin, 'name' | 'host'>): Promise<{ existed: boolean }>
  /** Lets a locked login connect again. `ensureLogin` does not unlock. */
  unlockLogin(admin: Session, login: Pick<ProvisionLogin, 'name' | 'host'>): Promise<{ existed: boolean }>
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
  }): Promise<{ created: boolean; passwordChanged: boolean }>
  /** Throws when the engine cannot store a name for the identity. */
  loginName(identity: string, server?: number): string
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

export interface IdentitySource {
  readonly id: string
  /** The identity a request carries, or null when this source has nothing to say about it. */
  identify(request: Request, ctx: { clientIp: string }): Promise<Identity | null>
  /** Interactive sources: where to send a browser that has no identity yet, and the way back. */
  loginRedirect?(request: Request, returnTo: string): Promise<Response>
  handleCallback?(request: Request): Promise<{ identity: Identity; returnTo: string } | Response>
  /** Where "log out" should also end the session at the source. */
  readonly logoutUrl?: string
}

export interface LoginPolicy {
  /** The database login of an identity on a server: name (through the engine's `loginName`) and password. */
  credentials(
    identity: Identity,
    server: { index: number; engine: EngineId },
  ): { name: string; password: string; host?: string }
}

/**
 * The first identity any source reports, in the configured order, so two sources can run side by
 * side during a migration. With `requireVerified`, unverified identities are skipped.
 */
export async function identify(
  sources: readonly IdentitySource[],
  request: Request,
  ctx: { clientIp: string },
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
