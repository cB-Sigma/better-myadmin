import { describe, expect, it } from 'vitest'
import { parseAcl, parseAclItem, privilegesOf } from '../../../src/server/admin/acl.ts'
import { parseTextArray } from '../../../src/server/admin/run.ts'

describe('aclitem', () => {
  it('reads grantee, privileges with grant options, and grantor', () => {
    expect(parseAclItem('alice=arwdDxt/postgres')).toEqual({
      grantee: 'alice',
      grantor: 'postgres',
      privileges: ['INSERT', 'SELECT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'].map(
        (privilege) => ({ privilege, grantable: false }),
      ),
    })
    expect(parseAclItem('bob=r*w/alice').privileges).toEqual([
      { privilege: 'SELECT', grantable: true },
      { privilege: 'UPDATE', grantable: false },
    ])
  })

  it('reads PUBLIC as a null grantee and an entry without privileges', () => {
    expect(parseAclItem('=Tc/postgres')).toEqual({
      grantee: null,
      grantor: 'postgres',
      privileges: [
        { privilege: 'TEMPORARY', grantable: false },
        { privilege: 'CONNECT', grantable: false },
      ],
    })
    expect(parseAclItem('alice=/postgres').privileges).toEqual([])
  })

  it('reads quoted role names, with doubled quotes, on either side', () => {
    expect(parseAclItem('"Ada Lovelace"=U/"o""dd=/name"')).toEqual({
      grantee: 'Ada Lovelace',
      grantor: 'o"dd=/name',
      privileges: [{ privilege: 'USAGE', grantable: false }],
    })
    // a quoted empty-looking name is a name, not PUBLIC
    expect(parseAclItem('"a=b"=X/x').grantee).toBe('a=b')
  })

  it('knows every letter of the manual, the later ones included', () => {
    expect(parseAclItem('r=XUCcTsAm/o').privileges.map((p) => p.privilege)).toEqual([
      'EXECUTE',
      'USAGE',
      'CREATE',
      'CONNECT',
      'TEMPORARY',
      'SET',
      'ALTER SYSTEM',
      'MAINTAIN',
    ])
  })

  it('refuses what is not an ACL entry', () => {
    expect(() => parseAclItem('nonsense')).toThrow(RangeError)
    expect(() => parseAclItem('a=Z/b')).toThrow(/Unknown privilege/)
    expect(() => parseAclItem('a=r')).toThrow(/grantor/)
    expect(() => parseAclItem('"a=r/b')).toThrow(/Unterminated/)
  })

  it('reads an array of entries as the server prints it', () => {
    const text = '{postgres=arwdDxt/postgres,"\\"Ada L\\"=r/postgres",=r/postgres}'
    expect(parseAcl(parseTextArray(text)).map((e) => e.grantee)).toEqual(['postgres', 'Ada L', null])
  })
})

describe('text arrays', () => {
  it('reads quoted, bare, empty and NULL elements', () => {
    expect(parseTextArray(null)).toEqual([])
    expect(parseTextArray('{}')).toEqual([])
    expect(parseTextArray('{a,b}')).toEqual(['a', 'b'])
    expect(parseTextArray('{"a,b","c\\"d","e\\\\f",NULL,"NULL",""}')).toEqual([
      'a,b',
      'c"d',
      'e\\f',
      null,
      'NULL',
      '',
    ])
  })
})

describe('privileges of a kind', () => {
  it('has MAINTAIN on tables from PostgreSQL 17 only', () => {
    expect(privilegesOf('table', 160004)).not.toContain('MAINTAIN')
    expect(privilegesOf('table', 170000)).toContain('MAINTAIN')
    expect(privilegesOf('sequence', 190000)).toEqual(['USAGE', 'SELECT', 'UPDATE'])
    expect(privilegesOf('database', 150000)).toEqual(['CREATE', 'CONNECT', 'TEMPORARY'])
  })
})
