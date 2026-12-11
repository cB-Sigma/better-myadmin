import { resolveConfig } from '@bettermyadmin/config'
import { FEATURE_KEYS } from '@bettermyadmin/engine-api/server'
import { PoolManager } from '@bettermyadmin/engine-mysql'
import { describe, expect, it } from 'vitest'
import { mysqlHost } from '../../src/engines/mysql-host.ts'
import { ServerEngines } from '../../src/engines/registry.ts'

/**
 * `Servers[i].neutral_api` in the registry: which servers the MySQL page services serve, and which
 * the engine-neutral API answers for. No server is contacted.
 */
describe('ServerEngines with neutral_api', () => {
  const cfg = resolveConfig({
    blowfish_secret: 'x'.repeat(32),
    DataDir: '',
    Servers: [
      { host: 'my' },
      { host: 'my2', neutral_api: true },
      { host: 'pg', engine: 'postgresql' },
      { host: 'pg2', engine: 'postgresql', neutral_api: true },
    ],
  })
  const pools = new PoolManager(cfg, mysqlHost)
  const engines = new ServerEngines(cfg, pools)

  it("the directive is off by default and is BetterMyAdmin's own", () => {
    expect(engines.configured(1).neutral_api).toBe(false)
    expect(engines.configured(2).neutral_api).toBe(true)
  })

  it('the MySQL page services serve every MySQL server, with the directive or without', () => {
    expect([1, 2, 3, 4].map((i) => engines.mysqlPages(i))).toEqual([true, true, false, false])
    expect(engines.of(1)).toBe(engines.of(2))
    expect(() => engines.of(3)).toThrow(/not served by the MySQL page services/)
    // what a MySQL server is read as does not depend on the directive
    expect(Object.keys(engines.server(2)).sort()).toEqual(Object.keys(engines.server(1)).sort())
    expect(engines.server(2).ssl_mode).toBe(engines.server(1).ssl_mode)
  })

  it('the neutral API answers for a MySQL server only when it asks, and always for PostgreSQL', () => {
    expect(engines.neutral(1)).toBeNull()
    const mysql = engines.neutral(2)
    expect(mysql?.id).toBe('mysql')
    expect(mysql?.descriptor).toBe(engines.descriptor(1))
    expect(engines.neutral(3)?.id).toBe('postgresql')
    // the directive means nothing on a PostgreSQL server
    expect(engines.neutral(4)).toBe(engines.neutral(3))
  })

  it('the MySQL engine has the ports it can serve, and no other', () => {
    const mysql = engines.neutral(2)
    const ports = FEATURE_KEYS.filter((k) => mysql?.feature(k) !== null)
    expect(ports).toEqual(expect.arrayContaining(['queryLanguage', 'sqlLanguage', 'definitions']))
    for (const absent of [
      'ddl',
      'accounts',
      'activity',
      'settings',
      'status',
      'maintenance',
      'explain',
      'nativeDump',
    ])
      expect(ports).not.toContain(absent)
    expect(mysql?.catalog.resolveContainer).toBeTypeOf('function')
    expect(mysql?.data.identify).toBeTypeOf('function')
  })

  it('an open request of a MySQL server carries the whole login, of another engine its name and password', () => {
    const creds = { user: 'u', password: 'p', collation: 'utf8mb4_bin' }
    const mine = engines.openRequest('sid', 2, creds, { level: 'server' })
    expect(mine.creds).toBe(creds)
    expect(mine.loginKey).toBe(engines.request('sid', 2, creds).loginKey)
    const other = engines.openRequest('sid', 3, creds, { level: 'server' })
    expect(other.creds).toEqual({ user: 'u', password: 'p' })
  })

  it('closing the engines leaves the pools of the page services to their owner', async () => {
    await engines.closeAll()
    await pools.closeAll()
  })
})
