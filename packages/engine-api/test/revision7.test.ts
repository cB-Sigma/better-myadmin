import { describe, expect, it } from 'vitest'
import type { LoginNameOptions, LoginProvisioner, SignonProvisioning } from '../src/server.ts'

/**
 * Interface revision 7 (docs/architecture/18-multi-engine.md#interface-revisions): `loginName`
 * takes `{ shorten }`, so that the login policy, not the engine, decides whether a name that is
 * too long is shortened. A provisioner written before it still fits the interface.
 */
describe('revision 7: the policy asks loginName to shorten', () => {
  it('an engine that refuses by default shortens when asked; one written before ignores the option', () => {
    const refusing: LoginProvisioner['loginName'] = (identity, _server, opts?: LoginNameOptions) =>
      identity.length <= 32
        ? { name: identity }
        : opts?.shorten === true
          ? { name: `${identity.slice(0, 23)}~00000000` }
          : { error: 'too long' }
    expect(refusing('x'.repeat(40))).toEqual({ error: 'too long' })
    expect(refusing('x'.repeat(40), undefined, { shorten: true })).toEqual({
      name: `${'x'.repeat(23)}~00000000`,
    })
    // revision 1's two-argument form is still a loginName
    const older: LoginProvisioner['loginName'] = (identity) => ({ name: identity })
    expect(older('y'.repeat(40), undefined, { shorten: true })).toEqual({ name: 'y'.repeat(40) })
    const helper: Pick<SignonProvisioning, 'loginName'> = {
      loginName: (identity, _server, opts) => (opts?.shorten === true ? identity.slice(0, 5) : identity),
    }
    expect(helper.loginName('abcdefgh', 1, { shorten: true })).toBe('abcde')
  })
})
