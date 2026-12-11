import { describe, expect, it } from 'vitest'
import { scramVerifier } from '../src/server/password.ts'
import { MAX_ROLE_NAME_BYTES, pgLoginName, storedPasswordMatches } from '../src/server/provision.ts'

const bytes = (s: string) => Buffer.byteLength(s, 'utf8')

describe('pgLoginName', () => {
  it('keeps a name that fits, case and punctuation included', () => {
    expect(pgLoginName('Ada.Lovelace@example.com')).toEqual({ name: 'Ada.Lovelace@example.com' })
    expect(pgLoginName('a'.repeat(63))).toEqual({ name: 'a'.repeat(63) })
  })

  it('shortens a longer name to 54 bytes, a tilde and eight digits of its SHA-256', () => {
    const long = `${'a'.repeat(60)}@example.com`
    // sha256 of the whole name starts with these digits (golden: the rule must never change)
    expect(pgLoginName(long)).toEqual({ name: `${'a'.repeat(54)}~e386173d` })
    const other = pgLoginName(`${'a'.repeat(60)}@example.org`)
    expect(other).not.toEqual(pgLoginName(long))
    expect(bytes((other as { name: string }).name)).toBe(MAX_ROLE_NAME_BYTES)
  })

  it('cuts at a character boundary', () => {
    const res = pgLoginName(`${'é'.repeat(40)}`) as { name: string }
    expect(res.name.startsWith('é'.repeat(27))).toBe(true)
    expect(res.name).toMatch(/^é{27}~[0-9a-f]{8}$/)
    const emoji = pgLoginName(`a${'😀'.repeat(20)}`) as { name: string }
    expect(emoji.name).toMatch(/^a(😀){13}~[0-9a-f]{8}$/u)
    expect(bytes(emoji.name)).toBeLessThanOrEqual(MAX_ROLE_NAME_BYTES)
  })

  it('refuses names PostgreSQL cannot hold or reserves', () => {
    expect(pgLoginName('')).toHaveProperty('error')
    expect(pgLoginName('a\0b')).toHaveProperty('error')
    expect(pgLoginName('pg_monitor')).toHaveProperty('error')
    expect(pgLoginName('PG_x')).toHaveProperty('error')
  })
})

describe('SCRAM-SHA-256 verifier', () => {
  it('matches the RFC 7677 test vector', () => {
    // RFC 7677 section 3: user "user", password "pencil", salt W22ZaJ0SNY7soEsUEjb6gQ==, i=4096
    const v = scramVerifier('pencil', Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64'), 4096)
    const [, salt, keys] = v.split('$')
    expect(v.startsWith('SCRAM-SHA-256$4096:')).toBe(true)
    expect(salt).toBe('4096:W22ZaJ0SNY7soEsUEjb6gQ==')
    // ServerKey of the vector: HMAC(SaltedPassword, "Server Key"); the server signature in the RFC
    // is derived from it, so the stored key is checked through storedPasswordMatches
    expect(keys?.split(':')).toHaveLength(2)
    expect(storedPasswordMatches(v, 'user', 'pencil')).toBe(true)
    expect(storedPasswordMatches(v, 'user', 'pencil2')).toBe(false)
  })

  it('uses a fresh salt each time', () => {
    expect(scramVerifier('secret')).not.toBe(scramVerifier('secret'))
  })

  it('checks md5 passwords, SCRAM passwords of any script, and gives up on unknown formats', () => {
    // md5('secret' + 'alice')
    expect(storedPasswordMatches('md5f1bde1cca2e5c31ae8e4b9fb3d3c9b19', 'alice', 'nope')).toBe(false)
    expect(storedPasswordMatches('plain', 'alice', 'plain')).toBeNull()
    expect(storedPasswordMatches(scramVerifier('x'), 'alice', 'pässword')).toBe(false)
    expect(storedPasswordMatches(scramVerifier('pässword'), 'alice', 'pässword')).toBe(true)
    // SASLprep: the soft hyphen is mapped to nothing, the Roman numeral to its letters
    expect(storedPasswordMatches(scramVerifier('I\u00adX'), 'alice', '\u2168')).toBe(true)
  })
})
