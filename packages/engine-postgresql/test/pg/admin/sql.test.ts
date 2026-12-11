import { describe, expect, it } from 'vitest'
import { passwordOperand } from '../../../src/server/admin/accounts.ts'
import { explainOptions, readPlan } from '../../../src/server/admin/explain.ts'
import { analyzeSql, clusterSql, reindexSql, vacuumSql } from '../../../src/server/admin/maintenance-sql.ts'
import {
  REDACTED,
  alterRoleSql,
  createRoleSql,
  defaultPrivilegeSql,
  dropOwnedSql,
  dropRoleSql,
  membershipSql,
  parameterName,
  parameterValue,
  privilegeSql,
  reassignOwnedSql,
  scopedSettingSql,
} from '../../../src/server/admin/role-sql.ts'
import { storedPasswordMatches } from '../../../src/server/provision.ts'

const V15 = 150000
const V16 = 160000
const V17 = 170000

describe('role statements', () => {
  it('creates a role with attributes, groups and a comment', () => {
    expect(
      createRoleSql({
        name: 'App "User"',
        login: true,
        createDb: false,
        connectionLimit: 5,
        validUntil: '2030-01-01',
        password: "p'w",
        memberOf: ['readers', 'Writers'],
        comment: "it's the app",
      }),
    ).toEqual([
      `CREATE ROLE "App ""User""" WITH NOCREATEDB LOGIN CONNECTION LIMIT 5 PASSWORD 'p''w' VALID UNTIL '2030-01-01' IN ROLE "readers", "Writers"`,
      `COMMENT ON ROLE "App ""User""" IS 'it''s the app'`,
    ])
    expect(createRoleSql({ name: 'plain' })).toEqual(['CREATE ROLE "plain"'])
  })

  it('never shows a password in a preview', () => {
    const [text] = createRoleSql({ name: 'a', password: 'top-secret' }, { redact: true })
    expect(text).toBe(`CREATE ROLE "a" WITH PASSWORD '${REDACTED}'`)
    expect(alterRoleSql('a', { password: 'top-secret' }, { redact: true }).join()).not.toContain('top-secret')
    expect(alterRoleSql('a', { password: null }, { redact: true })).toEqual([
      'ALTER ROLE "a" WITH PASSWORD NULL',
    ])
  })

  it('alters attributes first and renames last', () => {
    expect(
      alterRoleSql('old', {
        superuser: false,
        bypassRls: true,
        validUntil: null,
        comment: null,
        rename: 'new',
      }),
    ).toEqual([
      `ALTER ROLE "old" WITH NOSUPERUSER BYPASSRLS VALID UNTIL 'infinity'`,
      'COMMENT ON ROLE "old" IS NULL',
      'ALTER ROLE "old" RENAME TO "new"',
    ])
    expect(alterRoleSql('same', { rename: 'same' })).toEqual([])
    expect(() => alterRoleSql('a', { connectionLimit: 1.5 })).toThrow(RangeError)
  })

  it('drops roles', () => {
    expect(dropRoleSql(['a', 'B'], { ifExists: true })).toEqual(['DROP ROLE IF EXISTS "a", "B"'])
    expect(dropRoleSql([])).toEqual([])
  })

  it('writes membership options as each version takes them', () => {
    const base = { role: 'grp', member: 'usr' }
    expect(membershipSql({ action: 'grant', ...base, admin: true }, V15)).toEqual([
      'GRANT "grp" TO "usr" WITH ADMIN OPTION',
    ])
    expect(membershipSql({ action: 'grant', ...base, admin: false, inherit: false, set: true }, V16)).toEqual(
      ['GRANT "grp" TO "usr" WITH ADMIN FALSE, INHERIT FALSE, SET TRUE'],
    )
    expect(() => membershipSql({ action: 'grant', ...base, inherit: false }, V15)).toThrow(/PostgreSQL 16/)
    expect(membershipSql({ action: 'revoke', ...base, grantedBy: 'boss', cascade: true }, V16)).toEqual([
      'REVOKE "grp" FROM "usr" GRANTED BY "boss" CASCADE',
    ])
    expect(membershipSql({ action: 'revoke', ...base, optionOnly: 'admin' }, V15)).toEqual([
      'REVOKE ADMIN OPTION FOR "grp" FROM "usr"',
    ])
    expect(membershipSql({ action: 'revoke', ...base, optionOnly: 'set' }, V16)).toEqual([
      'REVOKE SET OPTION FOR "grp" FROM "usr"',
    ])
    expect(() => membershipSql({ action: 'revoke', ...base, optionOnly: 'inherit' }, V15)).toThrow(RangeError)
  })

  it('writes stored settings for a role, a database or both', () => {
    expect(scopedSettingSql({ role: 'r', name: 'work_mem', value: '64MB' })).toEqual([
      `ALTER ROLE "r" SET "work_mem" TO '64MB'`,
    ])
    expect(
      scopedSettingSql({ role: 'r', database: 'd', name: 'search_path', value: 'app, "My Schema", public' }),
    ).toEqual([`ALTER ROLE "r" IN DATABASE "d" SET "search_path" TO 'app', 'My Schema', 'public'`])
    expect(scopedSettingSql({ database: 'd', name: 'pg_stat_statements.track', value: null })).toEqual([
      'ALTER DATABASE "d" RESET "pg_stat_statements"."track"',
    ])
    expect(() => scopedSettingSql({ name: 'work_mem', value: '1' })).toThrow(RangeError)
  })

  it('accepts only parameter names, and quotes list values one by one', () => {
    expect(parameterName('Work_Mem')).toBe('"work_mem"')
    for (const bad of ['a b', 'a;drop', 'a.b.c', '', '1x', 'a"b'])
      expect(() => parameterName(bad)).toThrow(RangeError)
    expect(parameterValue('application_name', "a, b'c")).toBe(`'a, b''c'`)
    expect(parameterValue('search_path', '"$user", public')).toBe(`'$user', 'public'`)
    expect(parameterValue('search_path', '"a""b",c')).toBe(`'a"b', 'c'`)
    expect(parameterValue('search_path', '')).toBe(`''`)
  })
})

describe('privilege statements', () => {
  it('grants and revokes on every kind of object', () => {
    const to = { grantees: ['app', null] as (string | null)[] }
    expect(
      privilegeSql(
        {
          action: 'grant',
          target: { kind: 'table', schema: 's', name: 'T' },
          privileges: ['select', 'Update'],
          ...to,
        },
        V16,
      ),
    ).toEqual(['GRANT SELECT, UPDATE ON TABLE "s"."T" TO "app", PUBLIC'])
    expect(
      privilegeSql(
        {
          action: 'grant',
          target: { kind: 'column', schema: 's', table: 't', column: 'c"x' },
          privileges: ['SELECT', 'UPDATE'],
          grantees: ['app'],
          grantOption: true,
        },
        V16,
      ),
    ).toEqual(['GRANT SELECT ("c""x"), UPDATE ("c""x") ON TABLE "s"."t" TO "app" WITH GRANT OPTION'])
    expect(
      privilegeSql(
        {
          action: 'revoke',
          target: { kind: 'function', schema: 's', name: 'f', args: 'a integer, b text' },
          privileges: 'ALL',
          grantees: [null],
          cascade: true,
        },
        V16,
      ),
    ).toEqual(['REVOKE ALL PRIVILEGES ON ROUTINE "s"."f"(a integer, b text) FROM PUBLIC CASCADE'])
    expect(
      privilegeSql(
        {
          action: 'revoke',
          target: { kind: 'database', name: 'd' },
          privileges: ['temp'],
          grantees: ['x'],
          grantOption: true,
          grantedBy: 'g',
        },
        V16,
      ),
    ).toEqual(['REVOKE GRANT OPTION FOR TEMPORARY ON DATABASE "d" FROM "x" GRANTED BY "g"'])
    expect(
      privilegeSql(
        { action: 'grant', target: { kind: 'schema', schema: 'S' }, privileges: ['USAGE'], grantees: ['x'] },
        V16,
      ),
    ).toEqual(['GRANT USAGE ON SCHEMA "S" TO "x"'])
    expect(
      privilegeSql(
        {
          action: 'grant',
          target: { kind: 'sequence', schema: 's', name: 'q' },
          privileges: ['USAGE'],
          grantees: ['x'],
        },
        V16,
      ),
    ).toEqual(['GRANT USAGE ON SEQUENCE "s"."q" TO "x"'])
    expect(
      privilegeSql(
        {
          action: 'grant',
          target: { kind: 'type', schema: 's', name: 'y' },
          privileges: 'ALL',
          grantees: ['x'],
        },
        V16,
      ),
    ).toEqual(['GRANT ALL PRIVILEGES ON TYPE "s"."y" TO "x"'])
    expect(
      privilegeSql(
        {
          action: 'grant',
          target: { kind: 'parameter', name: 'work_mem' },
          privileges: ['SET', 'ALTER SYSTEM'],
          grantees: ['x'],
        },
        V16,
      ),
    ).toEqual(['GRANT SET, ALTER SYSTEM ON PARAMETER "work_mem" TO "x"'])
  })

  it('refuses a privilege the kind does not have, on this version', () => {
    const t = { kind: 'table', schema: 's', name: 't' } as const
    expect(() =>
      privilegeSql({ action: 'grant', target: t, privileges: ['EXECUTE'], grantees: ['x'] }, V17),
    ).toThrow(RangeError)
    expect(() =>
      privilegeSql({ action: 'grant', target: t, privileges: ['MAINTAIN'], grantees: ['x'] }, V16),
    ).toThrow(RangeError)
    expect(
      privilegeSql({ action: 'grant', target: t, privileges: ['MAINTAIN'], grantees: ['x'] }, V17),
    ).toEqual(['GRANT MAINTAIN ON TABLE "s"."t" TO "x"'])
    expect(() => privilegeSql({ action: 'grant', target: t, privileges: [], grantees: ['x'] }, V17)).toThrow(
      RangeError,
    )
    expect(() => privilegeSql({ action: 'grant', target: t, privileges: 'ALL', grantees: [] }, V17)).toThrow(
      RangeError,
    )
    expect(() =>
      privilegeSql(
        { action: 'grant', target: t, privileges: ['SELECT; DROP TABLE x'], grantees: ['x'] },
        V17,
      ),
    ).toThrow(RangeError)
  })

  it('writes default privileges', () => {
    expect(
      defaultPrivilegeSql(
        {
          action: 'grant',
          forRole: 'owner',
          inSchema: 'app',
          objects: 'tables',
          privileges: ['SELECT'],
          grantees: ['reader'],
        },
        V16,
      ),
    ).toEqual([
      'ALTER DEFAULT PRIVILEGES FOR ROLE "owner" IN SCHEMA "app" GRANT SELECT ON TABLES TO "reader"',
    ])
    expect(
      defaultPrivilegeSql(
        { action: 'revoke', objects: 'functions', privileges: ['EXECUTE'], grantees: [null] },
        V16,
      ),
    ).toEqual(['ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC'])
    expect(() =>
      defaultPrivilegeSql(
        { action: 'grant', inSchema: 's', objects: 'schemas', privileges: ['USAGE'], grantees: ['x'] },
        V16,
      ),
    ).toThrow(RangeError)
  })

  it('reassigns and drops what roles own', () => {
    expect(reassignOwnedSql(['a', 'b'], 'c')).toEqual(['REASSIGN OWNED BY "a", "b" TO "c"'])
    expect(dropOwnedSql(['a'], { cascade: true })).toEqual(['DROP OWNED BY "a" CASCADE'])
  })
})

describe('password operand', () => {
  it('is a SCRAM verifier for an ASCII password, an md5 hash when the server stores md5', () => {
    const scram = passwordOperand('correct horse', 'alice', 'scram-sha-256')
    expect(scram).toMatch(/^SCRAM-SHA-256\$4096:/)
    expect(storedPasswordMatches(scram, 'alice', 'correct horse')).toBe(true)
    const md5 = passwordOperand('pässword', 'alice', 'md5')
    expect(md5).toMatch(/^md5[0-9a-f]{32}$/)
    expect(storedPasswordMatches(md5, 'alice', 'pässword')).toBe(true)
  })
  it('refuses an empty password and a NUL', () => {
    expect(() => passwordOperand('', 'a', 'scram-sha-256')).toThrow(/empty/)
    expect(() => passwordOperand('a\0b', 'a', 'scram-sha-256')).toThrow(/NUL/)
  })
})

describe('maintenance statements', () => {
  const t = { schema: 'app', name: 'Order "Lines"' }
  it('writes VACUUM with the options of the version', () => {
    expect(vacuumSql(null, {}, V15)).toBe('VACUUM')
    expect(vacuumSql(t, { full: true, verbose: true, analyze: true }, V15)).toBe(
      'VACUUM (FULL, VERBOSE, ANALYZE) "app"."Order ""Lines"""',
    )
    expect(
      vacuumSql(
        { ...t, columns: ['a', 'B'] },
        {
          analyze: true,
          freeze: true,
          skipLocked: true,
          indexCleanup: 'auto',
          processToast: false,
          truncate: false,
          parallel: 2,
        },
        V15,
      ),
    ).toBe(
      'VACUUM (FREEZE, ANALYZE, SKIP_LOCKED, INDEX_CLEANUP AUTO, PROCESS_TOAST FALSE, TRUNCATE FALSE, PARALLEL 2) "app"."Order ""Lines""" ("a", "B")',
    )
    expect(
      vacuumSql(t, { processMain: false, skipDatabaseStats: true, bufferUsageLimit: '256MB' }, V16),
    ).toBe(
      `VACUUM (PROCESS_MAIN FALSE, SKIP_DATABASE_STATS TRUE, BUFFER_USAGE_LIMIT '256MB') "app"."Order ""Lines"""`,
    )
    expect(vacuumSql(null, { onlyDatabaseStats: true }, V16)).toBe('VACUUM (ONLY_DATABASE_STATS)')
  })
  it('refuses options a version does not have, and combinations that make no sense', () => {
    expect(() => vacuumSql(t, { processMain: true }, V15)).toThrow(/PostgreSQL 16/)
    expect(() => vacuumSql(t, { bufferUsageLimit: '1MB' }, V15)).toThrow(/PostgreSQL 16/)
    expect(() => vacuumSql(t, { bufferUsageLimit: "1MB'; DROP" }, V16)).toThrow(/buffer size/)
    expect(() => vacuumSql(t, { onlyDatabaseStats: true }, V16)).toThrow(/no table/)
    expect(() => vacuumSql(t, { full: true, parallel: 2 }, V16)).toThrow(/parallel/)
    expect(() => vacuumSql(t, { parallel: -1 }, V16)).toThrow(RangeError)
    expect(() => vacuumSql({ ...t, columns: ['a'] }, {}, V16)).toThrow(/ANALYZE/)
  })
  it('writes ANALYZE, REINDEX and CLUSTER', () => {
    expect(analyzeSql(null, { verbose: true }, V15)).toBe('ANALYZE (VERBOSE)')
    expect(analyzeSql({ ...t, columns: ['a'] }, { skipLocked: true }, V15)).toBe(
      'ANALYZE (SKIP_LOCKED) "app"."Order ""Lines""" ("a")',
    )
    expect(
      reindexSql({ kind: 'index', schema: 'app', name: 'i' }, { concurrently: true, verbose: true }, V15),
    ).toBe('REINDEX (VERBOSE) INDEX CONCURRENTLY "app"."i"')
    expect(reindexSql({ kind: 'table', schema: 'app', name: 't' }, { tablespace: 'fast' }, V15)).toBe(
      'REINDEX (TABLESPACE "fast") TABLE "app"."t"',
    )
    expect(reindexSql({ kind: 'schema', name: 'app' }, {}, V15)).toBe('REINDEX SCHEMA "app"')
    expect(reindexSql({ kind: 'database', name: 'db' }, {}, V15)).toBe('REINDEX DATABASE "db"')
    expect(() => reindexSql({ kind: 'system', name: 'db' }, { concurrently: true }, V15)).toThrow(RangeError)
    expect(clusterSql({ schema: 'app', name: 't', index: 'i' }, { verbose: true }, V15)).toBe(
      'CLUSTER (VERBOSE) "app"."t" USING "i"',
    )
    expect(clusterSql({ schema: 'app', name: 't' })).toBe('CLUSTER "app"."t"')
  })
})

describe('EXPLAIN', () => {
  it('writes the options of the version and refuses what the server would', () => {
    expect(explainOptions({ analyze: false }, V15)).toEqual(['FORMAT JSON'])
    expect(
      explainOptions(
        { analyze: true, buffers: true, wal: true, settings: true, timing: false, verbose: true },
        V15,
      ),
    ).toEqual([
      'FORMAT JSON',
      'ANALYZE TRUE',
      'VERBOSE TRUE',
      'SETTINGS TRUE',
      'BUFFERS TRUE',
      'WAL TRUE',
      'TIMING FALSE',
    ])
    expect(explainOptions({ analyze: false, genericPlan: true }, V16)).toContain('GENERIC_PLAN TRUE')
    expect(explainOptions({ analyze: true, memory: true, serialize: 'text' }, V17)).toEqual([
      'FORMAT JSON',
      'ANALYZE TRUE',
      'MEMORY TRUE',
      'SERIALIZE TEXT',
    ])
    expect(() => explainOptions({ analyze: false, genericPlan: true }, V15)).toThrow(/PostgreSQL 16/)
    expect(() => explainOptions({ analyze: true, genericPlan: true }, V16)).toThrow(/ANALYZE/)
    expect(() => explainOptions({ analyze: false, memory: true }, V16)).toThrow(/PostgreSQL 17/)
    expect(() => explainOptions({ analyze: false, serialize: 'text' }, V17)).toThrow(/ANALYZE/)
    expect(() => explainOptions({ analyze: false, wal: true }, V17)).toThrow(/ANALYZE/)
    expect(() => explainOptions({ analyze: false, timing: true }, V17)).toThrow(/ANALYZE/)
  })

  it('reads a JSON plan into a tree with exclusive times', () => {
    const plan = readPlan(
      [
        {
          Plan: {
            'Node Type': 'Hash Join',
            'Join Type': 'Inner',
            'Startup Cost': 1.5,
            'Total Cost': 30.25,
            'Plan Rows': 100,
            'Plan Width': 8,
            'Actual Startup Time': 0.1,
            'Actual Total Time': 10,
            'Actual Rows': 90,
            'Actual Loops': 1,
            'Hash Cond': '(a.id = b.id)',
            'Shared Hit Blocks': 7,
            Plans: [
              {
                'Node Type': 'Seq Scan',
                'Parent Relationship': 'Outer',
                'Relation Name': 'a',
                Schema: 'public',
                Alias: 'a',
                'Startup Cost': 0,
                'Total Cost': 10,
                'Plan Rows': 500,
                'Plan Width': 4,
                'Actual Startup Time': 0.01,
                'Actual Total Time': 2,
                'Actual Rows': 250,
                'Actual Loops': 2,
                Filter: '(x > 1)',
                'Rows Removed by Filter': 3,
              },
              {
                'Node Type': 'Index Scan',
                'Parent Relationship': 'InitPlan',
                'Subplan Name': 'InitPlan 1',
                'Index Name': 'b_pkey',
                'Actual Total Time': 5,
                'Actual Rows': 1,
                'Actual Loops': 1,
              },
              { 'Node Type': 'Result', 'Parent Relationship': 'Inner', 'Actual Rows': 0, 'Actual Loops': 0 },
            ],
          },
          'Planning Time': 0.5,
          'Execution Time': 11,
          Triggers: [{ 'Trigger Name': 'trg', Relation: 'a', Time: 0.2, Calls: 3 }],
          Settings: { work_mem: '64MB' },
          'Query Identifier': 42,
        },
      ],
      'EXPLAIN …',
    )
    expect(plan.planningMs).toBe(0.5)
    expect(plan.executionMs).toBe(11)
    expect(plan.settings).toEqual({ work_mem: '64MB' })
    expect(plan.triggers).toEqual([{ name: 'trg', relation: 'a', timeMs: 0.2, calls: 3 }])
    expect(plan.details).toEqual({ 'Query Identifier': 42 })
    const root = plan.root
    expect(root).toMatchObject({
      type: 'Hash Join',
      joinType: 'Inner',
      cost: { startup: 1.5, total: 30.25 },
      rows: 100,
      conditions: { 'Hash Cond': '(a.id = b.id)' },
      details: { 'Shared Hit Blocks': 7 },
    })
    // 10 − 2×2 of the scan; the InitPlan's time is not inside the join's
    expect(root.exclusiveMs).toBe(6)
    expect(root.children.map((c) => c.type)).toEqual(['Seq Scan', 'Index Scan', 'Result'])
    expect(root.children[0]).toMatchObject({
      schema: 'public',
      relation: 'a',
      conditions: { Filter: '(x > 1)' },
      details: { 'Rows Removed by Filter': 3 },
      actual: { rows: 250, loops: 2 },
      exclusiveMs: 4,
    })
    expect(root.children[1]?.subplan).toBe('InitPlan 1')
    // a node that never ran has loops 0 and no time
    expect(root.children[2]).toMatchObject({
      actual: { loops: 0, totalMs: null },
      exclusiveMs: null,
      cost: null,
    })
  })

  it('reads a plan without ANALYZE and refuses what is not a plan', () => {
    const plan = readPlan(
      [
        {
          Plan: {
            'Node Type': 'Result',
            'Startup Cost': 0,
            'Total Cost': 0.01,
            'Plan Rows': 1,
            'Plan Width': 4,
          },
        },
      ],
      'x',
    )
    expect(plan.root.actual).toBeNull()
    expect(plan.root.exclusiveMs).toBeNull()
    expect(plan.executionMs).toBeNull()
    expect(() => readPlan([], 'x')).toThrow(/no plan/)
  })
})
