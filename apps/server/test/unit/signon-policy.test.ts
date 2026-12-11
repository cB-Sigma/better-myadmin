import type { Identity } from '@bettermyadmin/engine-api/server'
import { describe, expect, it } from 'vitest'
import { cloudflareIdentity } from '../../src/auth/identity/index.ts'
import {
  derivePassword,
  hmacLoginPolicy,
  legacyLoginName,
  legacyLoginPolicy,
} from '../../src/auth/login-policy.ts'

/**
 * Golden values: produced by the sign-on module this pipeline replaces (its derivePassword and
 * identity functions), so existing accounts keep their names and passwords. Never regenerate them
 * from this code.
 */
const PASSWORDS: [sub: string, salt: string, suffix: string | undefined, password: string][] = [
  ['7335d417-61da-459d-899c-0a01c76a2f94', 's3cr3t-salt', undefined, 'fc6245aee70d3bd5b3851be7df2c5dc7'],
  ['7335d417-61da-459d-899c-0a01c76a2f94', 's3cr3t-salt', '!Aa1', 'fc6245aee70d3bd5b3851be7df2c!Aa1'],
  ['7335d417-61da-459d-899c-0a01c76a2f94', '', '', 'f773334568061b57ff624a0b42495f1c'],
  ['88bf3b6d86161464f6509f7219099e57.access', 's3cr3t-salt', '!Aa1', 'a09778a3e7b132565645b12e57e9!Aa1'],
  // a suffix longer than the digest: the module's slice with a negative end
  ['ünï-sub', 'sält', 'x'.repeat(40), `20676daf925abacc46c25012${'x'.repeat(40)}`],
]
const IDENTITIES: [
  claims: Record<string, unknown>,
  user: string | null,
  secret?: string,
  verbose?: string,
][] = [
  [
    { email: 'ada@example.com', sub: '7335d417', custom: { name: 'Ada L' } },
    'ada@example.com',
    '7335d417',
    'Ada L',
  ],
  [{ email: 'ada@example.com', sub: '7335d417' }, 'ada@example.com', '7335d417', 'ada@example.com'],
  [{ email: 'ada@example.com' }, null],
  [
    { email: '', sub: '', common_name: '88bf3b6d86161464f6509f7219099e57.access' },
    'svc-88bf3b6d86161464f6509f721909',
    '88bf3b6d86161464f6509f7219099e57.access',
    'Service token 88bf3b6d',
  ],
  [
    { common_name: 'we!rd$id.with-dash_and.dots' },
    'svc-werdid',
    'we!rd$id.with-dash_and.dots',
    'Service token werdid',
  ],
  [{ common_name: '!!!.access' }, null],
  [{ sub: 'x' }, null],
]

describe('the legacy derivation', () => {
  it.each(PASSWORDS)('derivePassword(%j, %j, %j)', (sub, salt, suffix, password) => {
    expect(derivePassword(sub, salt, suffix)).toBe(password)
  })

  it.each(IDENTITIES)('names %j as the module did', (claims, user, secret, verbose) => {
    const identity = cloudflareIdentity(claims, false)
    if (user === null) return expect(identity).toBeNull()
    expect(identity).not.toBeNull()
    expect(legacyLoginName(identity as Identity)).toBe(user)
    expect(identity?.subject).toBe(secret)
    expect(identity?.displayName).toBe(verbose)
  })

  it('gives the name, password and host of an identity', () => {
    const policy = legacyLoginPolicy({ salt: 's3cr3t-salt', suffix: '!Aa1', host: '10.%' })
    const person = cloudflareIdentity(
      { email: 'ada@example.com', sub: '7335d417-61da-459d-899c-0a01c76a2f94' },
      true,
    )
    expect(policy.credentials(person as Identity, { index: 1, engine: 'mysql' })).toEqual({
      name: 'ada@example.com',
      password: 'fc6245aee70d3bd5b3851be7df2c!Aa1',
      host: '10.%',
    })
    const service = cloudflareIdentity({ common_name: '88bf3b6d86161464f6509f7219099e57.access' }, true)
    expect(
      legacyLoginPolicy({ salt: 's3cr3t-salt', suffix: '!Aa1' }).credentials(service as Identity, {
        index: 1,
        engine: 'mysql',
      }),
    ).toEqual({
      name: 'svc-88bf3b6d86161464f6509f721909',
      password: 'a09778a3e7b132565645b12e57e9!Aa1',
    })
  })

  it('uses the subject as the name of a person without an email, and the engine name rule when given one', () => {
    const who: Identity = { subject: 'u-123', kind: 'person', verified: false, source: 'x' }
    expect(legacyLoginName(who)).toBe('u-123')
    const policy = legacyLoginPolicy({ salt: 's', loginName: (name, server) => `${server.engine}:${name}` })
    expect(policy.credentials(who, { index: 2, engine: 'postgresql' }).name).toBe('postgresql:u-123')
  })
})

describe('the HMAC policy', () => {
  const secret = 'k'.repeat(32)
  const who: Identity = {
    subject: 'u-123',
    email: 'ada@example.com',
    kind: 'person',
    verified: true,
    source: 'oidc',
  }

  it('derives 256 bits per server and subject', () => {
    const policy = hmacLoginPolicy({ secret })
    const a = policy.credentials(who, { index: 1, engine: 'mysql' })
    expect(a.name).toBe('ada@example.com')
    // HMAC-SHA-256(key, "1\0u-123"), base64url
    expect(a.password).toBe('BohPqKr49A5FP3WsGKTogsRho_SsNMPMbU4V9WIwfbE')
    expect(policy.credentials(who, { index: 1, engine: 'mysql' })).toEqual(a)
    expect(policy.credentials(who, { index: 2, engine: 'mysql' }).password).not.toBe(a.password)
    expect(policy.credentials({ ...who, subject: 'u-124' }, { index: 1, engine: 'mysql' }).password).not.toBe(
      a.password,
    )
    expect(
      hmacLoginPolicy({ secret, suffix: '!a' }).credentials(who, { index: 1, engine: 'mysql' }).password,
    ).toBe(`${a.password}!a`)
  })

  it('refuses a short secret', () => {
    expect(() => hmacLoginPolicy({ secret: 'short' })).toThrow(/32 bytes/)
  })
})
