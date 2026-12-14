import { describe, expect, it } from 'vitest'
import {
  granteeRows,
  manyChange,
  privilegeChanges,
  roleChange,
  roleFormOf,
  roleOf,
  sharedPrivileges,
  withheldKinds,
} from './model.ts'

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
  it('denies what is ticked to deny, and a grant or a revoke replaces a denial (SQL Server)', () => {
    const target = { kind: 'table', schema: 's', name: 't' }
    const held = new Map([['SELECT', { grantable: false, grantors: ['dbo'] }]])
    const base = { kind: 'privilege', target, grantees: ['b'] }
    // SELECT and DELETE become denied; UPDATE was denied and is now granted; INSERT was denied and is cleared
    expect(
      privilegeChanges(
        target,
        'b',
        held,
        new Map([
          ['SELECT', { grantable: false, denied: true }],
          ['DELETE', { grantable: false, denied: true }],
          ['UPDATE', { grantable: false }],
        ]),
        new Set(['UPDATE', 'INSERT']),
      ),
    ).toEqual([
      { ...base, action: 'revoke', privileges: ['INSERT'] },
      { ...base, action: 'deny', privileges: ['SELECT', 'DELETE'] },
      { ...base, action: 'grant', privileges: ['UPDATE'] },
    ])
    // what is denied and stays denied is no change
    expect(
      privilegeChanges(
        target,
        'b',
        new Map(),
        new Map([['DELETE', { grantable: false, denied: true }]]),
        new Set(['DELETE']),
      ),
    ).toEqual([])
  })
})

describe('grant on many objects', () => {
  const kinds = [
    { kind: 'schema', label: 'Schema', privileges: ['USAGE', 'CREATE'], wholeKind: null },
    { kind: 'table', label: 'Tables', privileges: ['SELECT', 'INSERT', 'UPDATE'], wholeKind: 'tables' },
    {
      kind: 'sequence',
      label: 'Sequences',
      privileges: ['USAGE', 'SELECT', 'UPDATE'],
      wholeKind: 'sequences',
    },
    { kind: 'type', label: 'Types', privileges: ['USAGE'], wholeKind: null },
  ]
  const objects = [
    { target: { kind: 'table', schema: 's', name: 'a' }, name: 'a', type: 'table' },
    { target: { kind: 'table', schema: 's', name: 'b' }, name: 'b', type: 'view' },
    { target: { kind: 'sequence', schema: 's', name: 'q' }, name: 'q', type: 'sequence' },
    { target: { kind: 'type', schema: 's', name: 'm' }, name: 'm', type: 'enum' },
  ]

  it('offers the privileges every selected kind has', () => {
    expect(sharedPrivileges(kinds, new Set(['table', 'sequence']))).toEqual(['SELECT', 'UPDATE'])
    expect(sharedPrivileges(kinds, new Set(['schema', 'sequence', 'type']))).toEqual(['USAGE'])
    expect(sharedPrivileges(kinds, new Set(['table', 'type']))).toEqual([])
    expect(sharedPrivileges(kinds, new Set())).toEqual([])
  })

  it('names a kind selected whole as a whole, the others one by one', () => {
    expect(
      manyChange('grant', 's', kinds, objects, new Set([0, 1, 2]), ['SELECT'], ['r', null], true, true),
    ).toEqual({
      kind: 'privilege-many',
      action: 'grant',
      objects: [],
      allIn: { schema: 's', kinds: ['tables', 'sequences'] },
      privileges: ['SELECT'],
      grantees: ['r', null],
      grantOption: true,
    })
    expect(manyChange('revoke', 's', kinds, objects, new Set([0, 3]), 'ALL', ['r'], true, true)).toEqual({
      kind: 'privilege-many',
      action: 'revoke',
      objects: [objects[0]?.target, objects[3]?.target],
      privileges: 'ALL',
      grantees: ['r'],
    })
    // a list cut at its limit does not hold every object of a kind: each is named
    expect(
      manyChange('grant', 's', kinds, objects, new Set([0, 1]), ['SELECT'], ['r'], false, false).objects,
    ).toHaveLength(2)
  })
})

describe('an engine that names its attributes (revision 6)', () => {
  const sql = roleOf({
    name: 'ana',
    canLogin: true,
    native: {
      login: true,
      authentication: 'sql',
      checkPolicy: true,
      checkExpiration: false,
      defaultDatabase: 'shop',
    },
  })
  const ATTRS = [
    'login',
    'superuser',
    'createDb',
    'createRole',
    'password',
    'memberOf',
    'checkPolicy',
    'checkExpiration',
    'defaultDatabase',
  ]

  it('reads how a login signs in, its policy and default database, and what it may not change', () => {
    expect(sql).toMatchObject({
      authentication: 'sql',
      checkPolicy: true,
      defaultDatabase: 'shop',
      readOnly: false,
    })
    expect(roleOf({ name: 'D\\x', canLogin: true, native: { readOnly: true } }).readOnly).toBe(true)
    expect(roleOf({ name: 'sysadmin', canLogin: false, native: { predefined: true } }).readOnly).toBe(true)
  })

  it('sends only what the engine has', () => {
    const form = {
      ...roleFormOf(null),
      name: 'bo',
      password: 'Pw-2026!x',
      connectionLimit: '5',
      comment: 'c',
      replication: true,
    }
    expect(roleChange(null, form, ATTRS)).toEqual({
      kind: 'create-role',
      role: {
        name: 'bo',
        login: true,
        superuser: false,
        createDb: false,
        createRole: false,
        checkPolicy: true,
        checkExpiration: false,
        password: 'Pw-2026!x',
      },
    })
    // without a list: the role model of PostgreSQL, no policy flags
    const pg = roleChange(null, form) as { role: Record<string, unknown> }
    expect(pg.role).toMatchObject({ replication: true, connectionLimit: 5, comment: 'c' })
    expect(pg.role).not.toHaveProperty('checkPolicy')
    expect(
      roleChange(sql, { ...roleFormOf(sql), checkExpiration: true, defaultDatabase: 'master' }, ATTRS),
    ).toEqual({
      kind: 'alter-role',
      name: 'ana',
      change: { checkExpiration: true, defaultDatabase: 'master' },
    })
  })

  it('keeps a denied privilege apart from what is held', () => {
    const [row] = granteeRows([
      {
        grantee: 'ana',
        grantor: 'dbo',
        privileges: [
          { privilege: 'SELECT', grantable: false },
          { privilege: 'DELETE', grantable: false, denied: true },
        ],
      },
    ])
    expect([...(row?.held.keys() ?? [])]).toEqual(['SELECT'])
    expect([...(row?.denied ?? [])]).toEqual(['DELETE'])
  })
})
