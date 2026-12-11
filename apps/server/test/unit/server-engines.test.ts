import { resolveConfig } from '@bettermyadmin/config'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { PoolManager } from '@bettermyadmin/engine-mysql'
import { describe, expect, it } from 'vitest'
import { ConsoleBusyError, ConsoleSessions } from '../../src/engines/console-sessions.ts'
import { recordId, recordToken } from '../../src/engines/http.ts'
import { mysqlHost } from '../../src/engines/mysql-host.ts'
import { ServerEngines, neutralServerConfig } from '../../src/engines/registry.ts'
import { ValidationError } from '../../src/http/errors.ts'

const config = (servers: Record<string, unknown>[]) =>
  resolveConfig({ blowfish_secret: 'x'.repeat(32), DataDir: '', Servers: servers })

/** Servers[i].engine → engine: the one place that decides. */
describe('ServerEngines', () => {
  const cfg = config([
    { host: 'my' },
    { host: 'pg', engine: 'postgresql', port: '5433' },
    { host: 'pg2', engine: 'postgresql', ssl: true, ssl_verify: false },
    { host: 'pg3', engine: 'postgresql', ssl: true },
    { host: 'pg4', engine: 'postgresql', ssl: true, ssl_mode: 'verify-ca' },
  ])
  const engines = new ServerEngines(cfg, new PoolManager(cfg, mysqlHost))

  it('a MySQL server is served by the ported pages, any other by its whole engine', () => {
    expect(engines.neutral(1)).toBeNull()
    expect(engines.of(1).descriptor.id).toBe('mysql')
    expect(engines.descriptor(1).id).toBe('mysql')
    expect(engines.extras(1).rootNames).toEqual(['root'])

    const pg = engines.neutral(2)
    expect(pg?.id).toBe('postgresql')
    expect(engines.descriptor(2)).toBe(pg?.descriptor)
    expect(engines.connector(2)).toBe(pg?.connector)
    expect(engines.extras(2).rootNames).toEqual(['postgres'])
    expect(typeof engines.extras(2).definition).toBe('function')
    expect(() => engines.of(2)).toThrow(/not served by the MySQL page services/)
    expect(() => engines.neutral(9)).toThrow()
  })

  it('reads a server as its engine does: ssl_mode from the shared directives when unset', () => {
    expect(engines.server(1)).toMatchObject({ index: 1, engine: 'mysql', host: 'my' })
    expect(engines.server(2)).toMatchObject({
      index: 2,
      engine: 'postgresql',
      host: 'pg',
      port: '5433',
      ssl_mode: 'prefer',
    })
    expect(engines.server(3).ssl_mode).toBe('require')
    expect(engines.server(4).ssl_mode).toBe('verify-full')
    expect(engines.server(5).ssl_mode).toBe('verify-ca')
    expect(neutralServerConfig(engines.configured(3), 3)).toMatchObject({ index: 3, ssl_mode: 'require' })
  })

  it('the server a login named replaces the configured one for a neutral engine only', () => {
    const creds = { user: 'u', password: 'p', host: 'other', port: 6000 }
    expect(engines.server(2, creds)).toMatchObject({
      host: 'other',
      port: '6000',
      engine: 'postgresql',
      index: 2,
    })
    // the MySQL connector reads the credentials itself
    expect(engines.server(1, creds)).toMatchObject({ host: 'my' })
  })

  it('dropping a session nobody opened anything for is harmless', async () => {
    await engines.dropSession('nobody')
    await engines.dropSessionsExcept(() => false)
    await engines.closeAll()
  })
})

function fakeSession() {
  const s = {
    destroyed: false,
    destroy: () => {
      s.destroyed = true
    },
  }
  return s as unknown as Session & { destroyed: boolean }
}

describe('ConsoleSessions', () => {
  it('a tab keeps its session between runs and runs one request at a time', async () => {
    const tabs = new ConsoleSessions()
    let opened = 0
    const open = async () => {
      opened += 1
      return fakeSession()
    }
    const a = await tabs.take('login', 'tab', 'db', open)
    await expect(tabs.take('login', 'tab', 'db', open)).rejects.toBeInstanceOf(ConsoleBusyError)
    a.done()
    const b = await tabs.take('login', 'tab', 'db', open)
    expect(b.session).toBe(a.session)
    expect(opened).toBe(1)
    b.done()
    // another scope: the tab starts over
    const c = await tabs.take('login', 'tab', 'other', open)
    expect(c.session).not.toBe(a.session)
    expect((a.session as unknown as { destroyed: boolean }).destroyed).toBe(true)
    c.discard()
    expect(tabs.size).toBe(0)
    expect(tabs.close('login', 'tab')).toBe(false)
  })

  it('evicts the quietest tab of a login at its limit, idle tabs after a while, and all at logout', async () => {
    const tabs = new ConsoleSessions({ perLogin: 2, idleMs: 1000 })
    const made: Array<Session & { destroyed: boolean }> = []
    const open = async () => {
      const s = fakeSession()
      made.push(s)
      return s
    }
    for (const tab of ['a', 'b', 'c']) (await tabs.take('l', tab, 'db', open)).done()
    expect(made.map((s) => s.destroyed)).toEqual([true, false, false])
    ;(await tabs.take('other', 'a', 'db', open)).done()
    expect(tabs.size).toBe(3)
    tabs.dropLogin('l')
    expect(made.map((s) => s.destroyed)).toEqual([true, true, true, false])
    tabs.evictIdle(Date.now() + 5000)
    expect(tabs.size).toBe(0)
    expect(made[3]?.destroyed).toBe(true)
  })

  it('knows what a tab or a run is executing until it ends', () => {
    const tabs = new ConsoleSessions()
    const target = { pid: 1 } as never
    const end = tabs.running('l', 'run', target)
    expect(tabs.target('l', 'run')).toBe(target)
    expect(tabs.target('other', 'run')).toBeNull()
    end()
    expect(tabs.target('l', 'run')).toBeNull()
  })
})

describe('record tokens', () => {
  const ctx = (user: string, hmacSecret: string, serverIndex = 1) =>
    ({
      get: (key: string) =>
        ({
          session: { hmacSecret, servers: { [String(serverIndex)]: { user } } },
          serverIndex,
          deps: { cfg: { blowfish_secret: 'installation' } },
          tr: { gettext: (s: string) => s },
        })[key],
    }) as never
  const orders: ObjectRef = {
    server: 1,
    path: [
      { kind: 'schema', name: 'app' },
      { kind: 'table', name: 'orders' },
    ],
  }
  const items: ObjectRef = {
    server: 1,
    path: [
      { kind: 'schema', name: 'app' },
      { kind: 'table', name: 'items' },
    ],
  }

  it('come back as the identity they were issued for', () => {
    const c = ctx('ada', 's1')
    const token = recordToken(c, orders, 'id.with.dots')
    expect(token).toMatch(/^[0-9a-f]{40}\.id\.with\.dots$/)
    expect(recordId(c, orders, token)).toBe('id.with.dots')
    expect(recordToken(c, orders, null)).toBeNull()
  })

  it('are refused for another container, login, session, or identity', () => {
    const c = ctx('ada', 's1')
    const token = recordToken(c, orders, 'k1')
    const mac = token.slice(0, 40)
    for (const [label, cc, ref, tok] of [
      ['another container', c, items, token],
      ['another user', ctx('bob', 's1'), orders, token],
      ['another session', ctx('ada', 's2'), orders, token],
      ['another identity', c, orders, `${mac}.k2`],
      ['no signature', c, orders, 'k1'],
      ['no identity', c, orders, `${mac}.`],
      ['empty', c, orders, ''],
    ] as const) {
      expect(() => recordId(cc, ref, tok), label).toThrow(ValidationError)
    }
  })
})
