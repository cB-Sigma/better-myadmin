import { describe, expect, it } from 'vitest'
import { readAccountChange } from '../../../src/server/admin/check.ts'
import { MANY_PER_STATEMENT, commonPrivileges, manyPrivilegeSql } from '../../../src/server/admin/role-sql.ts'

const V18 = 180000
const V16 = 160000

describe('grants on many objects', () => {
  it('names the objects of a kind in one list', () => {
    expect(
      manyPrivilegeSql(
        {
          action: 'grant',
          objects: [
            { kind: 'table', schema: 'shop', name: 'orders' },
            { kind: 'table', schema: 'shop', name: 'Items' },
          ],
          allIn: { schema: 'shop', kinds: ['sequences'] },
          privileges: ['SELECT', 'update'],
          grantees: ['reader', null],
          grantOption: true,
        },
        V18,
      ),
    ).toEqual([
      'GRANT SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA "shop" TO "reader", PUBLIC WITH GRANT OPTION',
      'GRANT SELECT, UPDATE ON TABLE "shop"."orders", "shop"."Items" TO "reader", PUBLIC WITH GRANT OPTION',
    ])
  })

  it('writes routines, types and schemas, and revokes with CASCADE', () => {
    expect(
      manyPrivilegeSql(
        {
          action: 'revoke',
          objects: [
            { kind: 'function', schema: 's', name: 'f', args: 'a integer, b text' },
            { kind: 'function', schema: 's', name: 'g', args: '' },
          ],
          privileges: 'ALL',
          grantees: ['app'],
          cascade: true,
        },
        V18,
      ),
    ).toEqual(['REVOKE ALL PRIVILEGES ON ROUTINE "s"."f"(a integer, b text), "s"."g"() FROM "app" CASCADE'])
    expect(
      manyPrivilegeSql(
        {
          action: 'grant',
          objects: [
            { kind: 'schema', schema: 'a' },
            { kind: 'schema', schema: 'b' },
          ],
          privileges: ['USAGE'],
          grantees: ['app'],
        },
        V18,
      ),
    ).toEqual(['GRANT USAGE ON SCHEMA "a", "b" TO "app"'])
  })

  it('splits a long list, keeping each statement bounded', () => {
    const objects = Array.from({ length: MANY_PER_STATEMENT + 1 }, (_, i) => ({
      kind: 'table' as const,
      schema: 's',
      name: `t${i}`,
    }))
    const out = manyPrivilegeSql({ action: 'grant', objects, privileges: ['SELECT'], grantees: ['r'] }, V18)
    expect(out).toHaveLength(2)
    expect(out[1]).toBe(`GRANT SELECT ON TABLE "s"."t${MANY_PER_STATEMENT}" TO "r"`)
  })

  it('refuses a privilege one of the kinds does not have', () => {
    expect(() =>
      manyPrivilegeSql(
        {
          action: 'grant',
          objects: [
            { kind: 'table', schema: 's', name: 't' },
            { kind: 'function', schema: 's', name: 'f', args: '' },
          ],
          privileges: ['SELECT'],
          grantees: ['r'],
        },
        V18,
      ),
    ).toThrow(/SELECT is not a privilege of a function/)
    expect(() =>
      manyPrivilegeSql(
        {
          action: 'grant',
          objects: [{ kind: 'table', schema: 's', name: 't' }],
          privileges: ['MAINTAIN'],
          grantees: ['r'],
        },
        V16,
      ),
    ).toThrow(/MAINTAIN is not a privilege of a table/)
  })

  it('refuses nothing named, nobody named and kinds it does not take', () => {
    expect(() =>
      manyPrivilegeSql({ action: 'grant', objects: [], privileges: ['SELECT'], grantees: ['r'] }, V18),
    ).toThrow(/No object/)
    expect(() =>
      manyPrivilegeSql(
        {
          action: 'grant',
          objects: [{ kind: 'table', schema: 's', name: 't' }],
          privileges: ['SELECT'],
          grantees: [],
        },
        V18,
      ),
    ).toThrow(/No grantee/)
    expect(() =>
      manyPrivilegeSql(
        {
          action: 'grant',
          objects: [{ kind: 'database', name: 'd' }],
          privileges: ['CONNECT'],
          grantees: ['r'],
        },
        V18,
      ),
    ).toThrow(/does not take a database/)
  })

  it('offers what every selected kind has', () => {
    expect(commonPrivileges(['table', 'sequence'], V18)).toEqual(['SELECT', 'UPDATE'])
    expect(commonPrivileges(['table', 'function'], V18)).toEqual([])
    expect(commonPrivileges(['schema', 'sequence', 'type'], V18)).toEqual(['USAGE'])
    expect(commonPrivileges(['sequence', 'type'], V18)).toEqual(['USAGE'])
    expect(commonPrivileges([], V18)).toEqual([])
  })

  it('reads the change from plain data and refuses what it does not know', () => {
    expect(
      readAccountChange({
        kind: 'privilege-many',
        action: 'grant',
        objects: [{ kind: 'table', schema: 's', name: 't' }],
        allIn: { schema: 's', kinds: ['routines'] },
        privileges: ['SELECT'],
        grantees: ['r', null],
      }),
    ).toEqual({
      kind: 'privilege-many',
      action: 'grant',
      objects: [{ kind: 'table', schema: 's', name: 't' }],
      allIn: { schema: 's', kinds: ['routines'] },
      privileges: ['SELECT'],
      grantees: ['r', null],
    })
    expect(() =>
      readAccountChange({
        kind: 'privilege-many',
        action: 'grant',
        objects: 'all',
        privileges: ['SELECT'],
        grantees: ['r'],
      }),
    ).toThrow(/objects must be a list/)
    expect(() =>
      readAccountChange({
        kind: 'privilege-many',
        action: 'grant',
        objects: [{ kind: 'table', schema: 's', name: 't', extra: 1 }],
        privileges: ['SELECT'],
        grantees: ['r'],
      }),
    ).toThrow(/objects.0.extra is not known/)
    expect(() =>
      readAccountChange({
        kind: 'privilege-many',
        action: 'grant',
        objects: [],
        allIn: { schema: 's', kinds: ['views'] },
        privileges: ['SELECT'],
        grantees: ['r'],
      }),
    ).toThrow(/allIn.kinds/)
  })
})
