import { describe, expect, it } from 'vitest'
import { dumpGlobals, settingClause, splitList } from '../src/index.ts'

describe('role settings', () => {
  it('splits a stored list into its names', () => {
    expect(splitList('public, "x y"')).toEqual(['public', 'x y'])
    expect(splitList('"a""b",c ,  "$user"')).toEqual(['a"b', 'c', '$user'])
    expect(splitList('')).toEqual([])
  })

  it('writes a list setting name by name and any other as one constant', () => {
    expect(settingClause('search_path=public, "x y"')).toBe(`search_path TO 'public', 'x y'`)
    expect(settingClause('work_mem=8MB')).toBe(`work_mem TO '8MB'`)
    expect(settingClause(`application_name=it's = me`)).toBe(`application_name TO 'it''s = me'`)
    expect(settingClause('my.Setting=1')).toBe(`"my.Setting" TO '1'`)
  })
})

describe('dumpGlobals', () => {
  /** a connection that answers from a table of query fragments */
  function fake(answers: Array<[string, Array<Array<string | null>>]>) {
    const seen: string[] = []
    return {
      seen,
      async query(text: string) {
        seen.push(text)
        return answers.find(([part]) => text.includes(part))?.[1] ?? []
      },
    }
  }

  it('leaves passwords out with a warning when the role may not read them', async () => {
    const conn = fake([
      ['server_version_num', [['160004']]],
      ['has_table_privilege', [['false']]],
      ['FROM pg_catalog.pg_roles r\n', [['app', 'f', 't', 'f', 'f', 't', 'f', 'f', '-1', null, null, null]]],
    ])
    const r = await dumpGlobals(conn)
    expect(r.warnings).toEqual(['Passwords are left out: only a superuser can read them.'])
    expect(r.script).toContain(
      'CREATE ROLE app;\nALTER ROLE app WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB LOGIN NOREPLICATION NOBYPASSRLS;',
    )
    expect(r.script).not.toContain('PASSWORD')
    expect(conn.seen.some((q) => q.includes('pg_authid r'))).toBe(false)
    expect(conn.seen[0]).toMatch(/^BEGIN .*READ ONLY/)
    expect(conn.seen.at(-1)).toBe('ROLLBACK')
  })

  it('orders memberships so that a grantor holds the ADMIN option before it grants', async () => {
    const conn = fake([
      ['server_version_num', [['170000']]],
      ['has_table_privilege', [['true']]],
      [
        'pg_auth_members',
        [
          ['team', 'bob', 'alice', 'f', 'f', 't', 'f'],
          ['team', 'alice', 'postgres', 't', 't', 'f', 't'],
        ],
      ],
    ])
    const r = await dumpGlobals(conn, { tablespaces: false })
    expect(r.script).toContain(
      'GRANT team TO alice WITH ADMIN OPTION, INHERIT FALSE GRANTED BY postgres;\nGRANT team TO bob WITH INHERIT TRUE, SET FALSE GRANTED BY alice;',
    )
  })

  it('rolls back when a query fails', async () => {
    const seen: string[] = []
    const conn = {
      async query(text: string) {
        seen.push(text)
        if (text.includes('server_version_num')) throw new Error('gone')
        return []
      },
    }
    await expect(dumpGlobals(conn)).rejects.toThrow('gone')
    expect(seen.at(-1)).toBe('ROLLBACK')
  })
})
