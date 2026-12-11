import { createHmac, pbkdf2Sync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  md5Verifier,
  passwordVerifier,
  preparePassword,
  scramKeys,
  scramVerifier,
} from '../src/server/password.ts'

/** SASLprep (RFC 4013) as the server applies it to passwords, and the verifiers made from the result. */
describe('preparePassword', () => {
  // the examples of RFC 4013, section 3
  it('maps the soft hyphen to nothing', () => {
    expect(preparePassword('I­X')).toBe('IX')
  })
  it('leaves plain ASCII alone, and keeps its case', () => {
    expect(preparePassword('user')).toBe('user')
    expect(preparePassword('USER')).toBe('USER')
  })
  it('normalises with NFKC', () => {
    expect(preparePassword('ª')).toBe('a')
    expect(preparePassword('Ⅸ')).toBe('IX')
  })
  it('falls back to the password as typed where SASLprep refuses it, as pg_saslprep does', () => {
    // a prohibited character (RFC 4013 example 6) and a broken bidirectional string (example 7)
    expect(preparePassword('\u0007')).toBe('\u0007')
    expect(preparePassword('ا1')).toBe('ا1')
  })
  it('maps the non-ASCII spaces to a space and composes', () => {
    expect(preparePassword('a b')).toBe('a b')
    expect(preparePassword('é')).toBe('é')
    expect(preparePassword('pässwörd')).toBe('pässwörd')
  })
})

describe('verifiers', () => {
  const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64')

  it('hash the prepared password: spellings SASLprep makes equal give one verifier', () => {
    expect(scramVerifier('I­X', salt)).toBe(scramVerifier('IX', salt))
    expect(scramVerifier('Ⅸ', salt)).toBe(scramVerifier('IX', salt))
    expect(scramVerifier('ix', salt)).not.toBe(scramVerifier('IX', salt))
  })

  it('are the SCRAM-SHA-256 keys of RFC 5802 over the UTF-8 bytes', () => {
    const password = 'pässwörd'
    const salted = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, 4096, 32, 'sha256')
    const serverKey = createHmac('sha256', salted).update('Server Key').digest()
    expect(scramKeys(password, salt, 4096).serverKey.equals(serverKey)).toBe(true)
    expect(scramVerifier(password, salt)).toMatch(
      /^SCRAM-SHA-256\$4096:W22ZaJ0SNY7soEsUEjb6gQ==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/,
    )
  })

  it('follow password_encryption, and never hold the clear text', () => {
    expect(passwordVerifier('sécret', 'alice', 'scram-sha-256')).toMatch(/^SCRAM-SHA-256\$4096:/)
    expect(passwordVerifier('sécret', 'alice', 'md5')).toBe(md5Verifier('sécret', 'alice'))
    expect(md5Verifier('secret', 'alice')).toMatch(/^md5[0-9a-f]{32}$/)
    for (const encryption of ['scram-sha-256', 'md5']) {
      expect(passwordVerifier('sécret', 'alice', encryption)).not.toContain('sécret')
    }
  })

  it('refuse what no role can have as a password', () => {
    expect(() => passwordVerifier('', 'alice', 'scram-sha-256')).toThrow(RangeError)
    expect(() => passwordVerifier('a\u0000b', 'alice', 'scram-sha-256')).toThrow(RangeError)
  })
})
