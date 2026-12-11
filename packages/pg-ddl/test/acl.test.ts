import { describe, expect, it } from 'vitest'
import { aclStatements } from '../src/acl.ts'
import type { AclEntry } from '../src/model.ts'

const e = (grantor: string, grantee: string | null, privilege: string, grantable = false): AclEntry => ({
  grantor,
  grantee,
  privilege,
  grantable,
})
const TABLE = ['INSERT', 'SELECT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
const ownerDefaults = TABLE.map((p) => e('alice', 'alice', p))

describe('aclStatements', () => {
  it('writes nothing for an ACL that was never changed', () => {
    expect(aclStatements({ on: 'TABLE t', acl: null, defaults: ownerDefaults, owner: 'alice' })).toEqual([])
  })

  it('grants what is not a default, one statement per grantee and grant option, in stored order', () => {
    const acl = [
      ...ownerDefaults,
      e('alice', 'bob', 'SELECT'),
      e('alice', 'bob', 'UPDATE', true),
      e('alice', null, 'SELECT'),
      e('alice', 'bob', 'INSERT'),
    ]
    expect(aclStatements({ on: 'TABLE s.t', acl, defaults: ownerDefaults, owner: 'alice' })).toEqual([
      'GRANT SELECT, INSERT ON TABLE s.t TO bob;',
      'GRANT UPDATE ON TABLE s.t TO bob WITH GRANT OPTION;',
      'GRANT SELECT ON TABLE s.t TO PUBLIC;',
    ])
  })

  it('says ALL for every privilege of the kind', () => {
    const acl = [...ownerDefaults, ...TABLE.map((p) => e('alice', 'Bob', p))]
    expect(aclStatements({ on: 'TABLE t', acl, defaults: ownerDefaults, owner: 'alice' })).toEqual([
      'GRANT ALL ON TABLE t TO "Bob";',
    ])
  })

  it('revokes the defaults that are gone, ALL when none of a grantee is left', () => {
    const defaults = [e('alice', 'alice', 'EXECUTE'), e('alice', null, 'EXECUTE')]
    expect(
      aclStatements({ on: 'FUNCTION f()', acl: [e('alice', 'alice', 'EXECUTE')], defaults, owner: 'alice' }),
    ).toEqual(['REVOKE ALL ON FUNCTION f() FROM PUBLIC;'])
    const acl = ownerDefaults.filter((x) => x.privilege !== 'TRUNCATE')
    expect(aclStatements({ on: 'TABLE t', acl, defaults: ownerDefaults, owner: 'alice' })).toEqual([
      'REVOKE TRUNCATE ON TABLE t FROM alice;',
    ])
  })

  it('grants as the grantor when that is not the owner, unless told not to', () => {
    const acl = [...ownerDefaults, e('alice', 'bob', 'SELECT', true), e('bob', 'carol', 'SELECT')]
    expect(
      aclStatements({ on: 'TABLE t', acl, defaults: ownerDefaults, owner: 'alice', asGrantor: true }),
    ).toEqual([
      'GRANT SELECT ON TABLE t TO bob WITH GRANT OPTION;',
      'SET SESSION AUTHORIZATION bob;',
      'GRANT SELECT ON TABLE t TO carol;',
      'RESET SESSION AUTHORIZATION;',
    ])
    expect(aclStatements({ on: 'TABLE t', acl, defaults: ownerDefaults, owner: 'alice' })).toHaveLength(2)
  })

  it('names the column for a column privilege and never says ALL there', () => {
    expect(
      aclStatements({
        on: 'TABLE t',
        acl: [e('alice', 'bob', 'SELECT'), e('alice', 'bob', 'UPDATE')],
        defaults: [],
        owner: 'alice',
        column: 'Note',
      }),
    ).toEqual(['GRANT SELECT ("Note"), UPDATE ("Note") ON TABLE t TO bob;'])
  })

  it('prefixes default privileges', () => {
    const prefix = 'ALTER DEFAULT PRIVILEGES FOR ROLE alice IN SCHEMA app '
    expect(
      aclStatements({
        on: 'TABLES',
        acl: [e('alice', 'bob', 'SELECT')],
        defaults: [],
        owner: 'alice',
        prefix,
      }),
    ).toEqual(['ALTER DEFAULT PRIVILEGES FOR ROLE alice IN SCHEMA app GRANT SELECT ON TABLES TO bob;'])
  })
})
