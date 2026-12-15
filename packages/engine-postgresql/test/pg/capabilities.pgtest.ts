import { CAPABILITIES } from '@bettermyadmin/engine-api'
import type { FeatureKey } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PG_STATIC_CAPABILITIES } from '../../src/descriptor/index.ts'
import { connectionFacts, deriveCapabilities } from '../../src/server/capabilities.ts'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import {
  PLAIN,
  SUPER,
  admin,
  collect,
  dbScope,
  dropDatabase,
  freshDatabase,
  named,
  request,
  rowsOf,
  sql,
} from './support.ts'

const DB = named('caps')
const MONITOR = { user: named('monitor'), password: 'monitor-secret' }
const engine = createPostgresqlEngine()

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    DB,
    `DROP ROLE IF EXISTS ${MONITOR.user};
     CREATE ROLE ${MONITOR.user} LOGIN CREATEDB CREATEROLE PASSWORD '${MONITOR.password}';
     GRANT pg_monitor, pg_signal_backend TO ${MONITOR.user};
     GRANT CREATE ON DATABASE ${DB} TO ${MONITOR.user};
     CREATE EXTENSION IF NOT EXISTS pg_stat_statements;`,
  )
})
afterAll(async () => {
  await engine.connector.closeAll()
  await dropDatabase(DB)
  await admin('postgres', `DROP ROLE IF EXISTS ${MONITOR.user}`)
})

describe('connection facts', () => {
  it('reads the attributes of a superuser', async () => {
    const s = await engine.connector.open(request(dbScope(DB)))
    const facts = await connectionFacts(s)
    expect(facts).toMatchObject({
      role: SUPER.user,
      flavor: 'postgresql',
      superuser: true,
      createRole: true,
      createDb: true,
      monitor: true,
      readAllStats: true,
      readAllSettings: true,
      signalBackend: true,
      createInDatabase: true,
    })
    expect(facts.versionNum).toBe(s.identity.versionInt)
    expect(facts.extensions).toHaveProperty('plpgsql')
    expect(facts.extensions).toHaveProperty('pg_stat_statements')
    // installed in the database; the view answers only when the server also preloads the library
    const preload = rowsOf(await collect(s.execute(sql('SHOW shared_preload_libraries'))))[0]?.[0] ?? ''
    expect(facts.statStatements).toBe(/(^|,)\s*pg_stat_statements\s*(,|$)/.test(preload as string))
    expect(facts).toMatchObject({ inRecovery: false, readOnly: false })
    s.release()
  })

  it('reads the attributes of a role with nothing', async () => {
    const s = await engine.connector.open(request(dbScope(DB), { creds: PLAIN }))
    expect(await connectionFacts(s)).toMatchObject({
      role: PLAIN.user,
      superuser: false,
      createRole: false,
      createDb: false,
      replication: false,
      bypassRls: false,
      monitor: false,
      readAllStats: false,
      readAllSettings: false,
      signalBackend: false,
      createInDatabase: false,
    })
    s.release()
  })

  it('reads memberships of predefined roles and role attributes', async () => {
    const s = await engine.connector.open(request(dbScope(DB), { creds: MONITOR }))
    expect(await connectionFacts(s)).toMatchObject({
      superuser: false,
      createRole: true,
      createDb: true,
      monitor: true,
      readAllStats: true,
      readAllSettings: true,
      signalBackend: true,
      createInDatabase: true,
    })
    s.release()
  })
})

describe('capabilities', () => {
  it('declares the core for every role, in the vocabulary', async () => {
    for (const creds of [SUPER, PLAIN]) {
      const s = await engine.connector.open(request(dbScope(DB), { creds }))
      const caps = await engine.capabilities(s)
      // the core, the keys of the administration ports, and what only a superuser has of them
      const admin = [
        'accounts',
        'accounts.roles',
        'accounts.memberships',
        'accounts.changeOwnPassword',
        'activity',
        'activity.cancel',
        'activity.terminate',
        'settings',
        'status',
        // the extension is in this database; whether the server loaded it a plain role cannot see
        'status.statements',
        'maintenance',
        'query.explain',
        'query.explain.visual',
        'query.explain.analyze',
        // definitions, the object kinds with a form (databases, schemas, extensions, sequences), dump and COPY
        'structure.definitions',
        'structure.create',
        'structure.alter',
        'structure.rename',
        'structure.comments',
        'ddl.preview',
        'structure.compare',
        'structure.duplicate',
        'structure.empty',
        'structure.normalize',
        'objects.extension',
        'export.nativeDump',
        'export.globals',
        'import.nativeDump',
        'import.bulk',
        'export.bulk',
      ]
      const superOnly = ['signon.provision', 'settings.write', 'status.advisor', 'replication']
      expect(caps.toJSON()).toEqual(
        CAPABILITIES.filter(
          (k) =>
            PG_STATIC_CAPABILITIES.includes(k) ||
            admin.includes(k) ||
            (superOnly.includes(k) && creds === SUPER),
        ),
      )
      expect(
        caps.all(
          'schemas',
          'query.sql',
          'edit.rows',
          'edit.keyless',
          'edit.returning',
          'count.estimate',
          'paging.offset',
          'query.transactionStatus',
          'objects.foreignTable',
        ),
      ).toBe(true)
      // nothing formats or lints PostgreSQL's SQL in this build
      expect(caps.any('query.format', 'query.lint')).toBe(false)
      // no feature port, no capability, whatever the role is
      expect(caps.any('edit.replace', 'paging.cursor', 'objects.policy')).toBe(false)
      s.release()
    }
  })

  it('switches on the keys of a feature port only when the port exists and the role may use it', async () => {
    const all = new Set<FeatureKey>([
      'ddl',
      'accounts',
      'provisioning',
      'activity',
      'settings',
      'status',
      'maintenance',
      'explain',
      'nativeDump',
      'replication',
    ])
    const facts = async (creds: typeof SUPER) => {
      const s = await engine.connector.open(request(dbScope(DB), { creds }))
      try {
        return await connectionFacts(s)
      } finally {
        s.release()
      }
    }
    const root = deriveCapabilities(await facts(SUPER), all)
    const plain = deriveCapabilities(await facts(PLAIN), all)
    const monitor = deriveCapabilities(await facts(MONITOR), all)
    for (const keys of [root, plain, monitor]) for (const k of keys) expect(CAPABILITIES).toContain(k)
    expect(root).toEqual(
      expect.arrayContaining([
        'settings.write',
        'signon.provision',
        'status.advisor',
        'replication',
        'structure.create',
      ]),
    )
    expect(plain).toEqual(
      expect.arrayContaining(['activity', 'accounts.changeOwnPassword', 'settings', 'status']),
    )
    for (const k of ['settings.write', 'signon.provision', 'status.advisor', 'replication'] as const)
      expect(plain).not.toContain(k)
    expect(monitor).toEqual(expect.arrayContaining(['signon.provision', 'status.advisor', 'replication']))
    expect(monitor).not.toContain('settings.write')
    // what PostgreSQL does not have is never on
    for (const k of [
      'accounts.hosts',
      'objects.event',
      'binlog',
      'storageEngines',
      'charsets',
      'plugins',
      'metadata.pmadb',
    ] as const) {
      expect(root).not.toContain(k)
    }
  })

  it('takes editing away from a connection whose transactions are read-only', async () => {
    await admin('postgres', `ALTER ROLE ${MONITOR.user} SET default_transaction_read_only = on`)
    try {
      const s = await engine.connector.open(request(dbScope(DB), { creds: MONITOR }))
      expect(await connectionFacts(s)).toMatchObject({ readOnly: true, inRecovery: false })
      const caps = await engine.capabilities(s)
      expect(caps.any('edit.rows', 'edit.keyless', 'edit.unset', 'edit.returning')).toBe(false)
      expect(caps.all('query.sql', 'count.exact', 'filter.raw')).toBe(true)
      s.release()
    } finally {
      await admin('postgres', `ALTER ROLE ${MONITOR.user} RESET default_transaction_read_only`)
    }
  })

  it('has the SQL language, provisioning, definitions, DDL, dump and administration ports', () => {
    expect(engine.feature('sqlLanguage')).not.toBeNull()
    expect(engine.feature('sqlLanguage')?.format).toBeUndefined()
    expect(engine.feature('sqlLanguage')?.lint).toBeUndefined()
    for (const key of ['ddl', 'definitions', 'nativeDump'] as const)
      expect(engine.feature(key)).not.toBeNull()
    for (const key of [
      'provisioning',
      'accounts',
      'activity',
      'settings',
      'status',
      'maintenance',
      'explain',
      'replication',
    ] as const) {
      expect(engine.feature(key)).not.toBeNull()
    }
  })
})
