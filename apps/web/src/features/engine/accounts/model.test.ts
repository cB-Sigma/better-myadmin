import { describe, expect, it } from 'vitest'
import { granteeRows, privilegeChanges, roleChange, roleFormOf, roleOf, withheldKinds } from './model.ts'

const account = {
  name: 'app',
  canLogin: true,
  native: {
    superuser: false,
    inherit: true,
    createRole: false,
    createDb: true,
    login: true,
    replication: false,
    bypassRls: false,
    connectionLimit: -1,
    validUntil: null,
    comment: 'the app',
    predefined: false,
    memberOf: [
      { role: 'readers', member: 'app', grantor: 'postgres', admin: false, inherit: true, set: true },
    ],
    members: [],
    settings: [],
  },
}

describe('roles', () => {
  it('reads a role of the generic list, and one that says little', () => {
    expect(roleOf(account)).toMatchObject({ name: 'app', createDb: true, login: true, connectionLimit: -1 })
    expect(roleOf({ name: 'x', canLogin: false, native: {} })).toMatchObject({
      login: false,
      inherit: true,
      memberOf: [],
      connectionLimit: -1,
    })
  })
  it('creates with the whole definition', () => {
    const form = {
      ...roleFormOf(null),
      name: 'new',
      password: 'pw',
      connectionLimit: '3',
      memberOf: ['readers'],
    }
    expect(roleChange(null, form)).toEqual({
      kind: 'create-role',
      role: {
        name: 'new',
        login: true,
        superuser: false,
        createDb: false,
        createRole: false,
        inherit: true,
        replication: false,
        bypassRls: false,
        connectionLimit: 3,
        password: 'pw',
        memberOf: ['readers'],
      },
    })
  })
  it('alters only what differs, and nothing is no change', () => {
    const role = roleOf(account)
    expect(roleChange(role, roleFormOf(role))).toBeNull()
    expect(
      roleChange(role, {
        ...roleFormOf(role),
        name: 'app2',
        createDb: false,
        comment: '',
        connectionLimit: '5',
        validUntil: '2030-01-01',
      }),
    ).toEqual({
      kind: 'alter-role',
      name: 'app',
      change: {
        createDb: false,
        connectionLimit: 5,
        validUntil: '2030-01-01',
        comment: null,
        rename: 'app2',
      },
    })
    expect(roleChange(role, { ...roleFormOf(role), password: 'x' })).toEqual({
      kind: 'alter-role',
      name: 'app',
      change: { password: 'x' },
    })
  })
})

describe('privileges', () => {
  const db = { kind: 'database', name: 'shop' }
  it('says what the role may not change although the engine has a form for it', () => {
    const accounts = {
      changeKinds: ['membership'],
      allChangeKinds: ['membership', 'privilege', 'create-role'],
    }
    expect(withheldKinds(accounts, ['privilege', 'default-privilege'])).toEqual(['privilege'])
    expect(withheldKinds(accounts, ['membership'])).toEqual([])
    // a server that does not say what it has withholds nothing that is known
    expect(withheldKinds({ changeKinds: [] }, ['privilege'])).toEqual([])
    expect(withheldKinds(undefined, ['privilege'])).toEqual([])
  })
  const entries = [
    { grantee: 'b', grantor: 'o', privileges: [{ privilege: 'SELECT', grantable: false }] },
    { grantee: null, grantor: 'o', privileges: [{ privilege: 'SELECT', grantable: false }] },
    {
      grantee: 'b',
      grantor: 'x',
      privileges: [
        { privilege: 'SELECT', grantable: true },
        { privilege: 'UPDATE', grantable: true },
      ],
    },
  ]
  it('has one row per grantee, everyone first', () => {
    const rows = granteeRows(entries)
    expect(rows.map((r) => r.grantee)).toEqual([null, 'b'])
    expect(rows[1]?.held.get('SELECT')).toEqual({ grantable: true, grantors: ['o', 'x'] })
  })
  it('turns a ticked matrix row into grants and revokes', () => {
    const target = { kind: 'table', schema: 's', name: 't' }
    const held = granteeRows(entries)[1]?.held ?? new Map()
    const want = new Map([
      ['SELECT', { grantable: false }],
      ['INSERT', { grantable: false }],
      ['DELETE', { grantable: true }],
    ])
    expect(privilegeChanges(target, 'b', held, want)).toEqual([
      { kind: 'privilege', target, grantees: ['b'], action: 'revoke', privileges: ['UPDATE'] },
      {
        kind: 'privilege',
        target,
        grantees: ['b'],
        action: 'revoke',
        privileges: ['SELECT'],
        grantOption: true,
      },
      { kind: 'privilege', target, grantees: ['b'], action: 'grant', privileges: ['INSERT'] },
      {
        kind: 'privilege',
        target,
        grantees: ['b'],
        action: 'grant',
        privileges: ['DELETE'],
        grantOption: true,
      },
    ])
    expect(
      privilegeChanges(
        target,
        'b',
        held,
        new Map([...held].map(([p, h]) => [p, { grantable: h.grantable }])),
      ),
    ).toEqual([])
  })
})
