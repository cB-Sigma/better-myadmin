import { resolveConfig } from '@bettermyadmin/config'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { PoolManager } from '@bettermyadmin/engine-mysql'
import { describe, expect, it } from 'vitest'
import { ConsoleBusyError, ConsoleExpiredError, ConsoleSessions } from '../../src/engines/console-sessions.ts'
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
    expect(engines.rootAccounts(1)).toEqual(['root'])

    const pg = engines.neutral(2)
    expect(pg?.id).toBe('postgresql')
    expect(engines.descriptor(2)).toBe(pg?.descriptor)
    expect(engines.connector(2)).toBe(pg?.connector)
    expect(engines.rootAccounts(2)).toEqual(['postgres'])
    expect(engines.neutral(2)?.feature('definitions')).not.toBeNull()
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

  it('tells an engine without accounts who the person is, and no other engine', () => {
    const both = config([
      { host: 'my' },
      { engine: 'sqlite', auth_type: 'signon', sqlite_files: [{ path: '/a.db' }] },
    ])
    const reg = new ServerEngines(both, new PoolManager(both, mysqlHost))
    const creds = {
      user: 'ada@example.com',
      password: '',
      person: { email: 'ada@example.com', groups: ['dba'] },
      // what a sign-on hands over may not widen the configured files
      overrides: { verbose: 'Ada', sqlite_files: [{ path: '/etc/x.db' }] },
    }
    const sq = reg.openRequest('s1', 2, creds, { level: 'server' })
    expect(sq.person).toEqual({ user: 'ada@example.com', email: 'ada@example.com', groups: ['dba'] })
    expect(sq.server.sqlite_files).toEqual([{ path: '/a.db' }])
    expect(reg.openRequest('s1', 2, { user: 'tim', password: '' }, { level: 'server' }).person).toEqual({
      user: 'tim',
      groups: [],
    })
    expect(reg.openRequest('s1', 1, creds, { level: 'server' }).person).toBeUndefined()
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

  it('a tab with an open transaction is kept longer, and is told when its session was ended', async () => {
    let now = 1_000_000
    const tabs = new ConsoleSessions({ idleMs: 600_000, openIdleMs: 3_600_000, now: () => now })
    expect(tabs.limits).toEqual({ idleTimeout: 600, transactionIdleTimeout: 3600 })
    const made: Array<Session & { destroyed: boolean }> = []
    const open = async () => {
      const s = fakeSession()
      made.push(s)
      return s
    }
    const run = async (tab: string, transaction: 'idle' | 'open' | 'failed' | null) =>
      (await tabs.take('l', tab, 'db', open)).done(transaction)

    await run('quiet', 'idle')
    await run('writing', 'open')
    expect(tabs.state('l', 'quiet')).toEqual({
      alive: true,
      transaction: 'idle',
      idleExpiresAt: now + 600_000,
      expired: false,
    })
    expect(tabs.state('l', 'writing').idleExpiresAt).toBe(now + 3_600_000)

    // past the plain limit: the tab without a transaction goes, and quietly gets a new session
    now += 601_000
    tabs.evictIdle()
    expect(made.map((s) => s.destroyed)).toEqual([true, false])
    expect(tabs.state('l', 'quiet')).toEqual({
      alive: false,
      transaction: null,
      idleExpiresAt: null,
      expired: false,
    })
    await run('quiet', 'idle')
    expect(made).toHaveLength(3)

    // a keep-alive counts as use: the limit starts again, and only for a session that is there
    now += 2_000_000
    expect(tabs.state('l', 'writing', true).idleExpiresAt).toBe(now + 3_600_000)
    expect(tabs.state('l', 'nothing', true).alive).toBe(false)
    now += 3_000_000
    expect(tabs.state('l', 'writing').alive).toBe(true)

    // past the longer limit: ended, and remembered
    now += 3_601_000
    expect(tabs.state('l', 'writing')).toEqual({
      alive: false,
      transaction: null,
      idleExpiresAt: null,
      expired: true,
    })
    expect(made[1]?.destroyed).toBe(true)
    // the state does not use up the news; the next run gets it, once
    expect(tabs.state('l', 'writing', true).expired).toBe(true)
    const refused = await tabs.take('l', 'writing', 'db', open).catch((e) => e)
    expect(refused).toBeInstanceOf(ConsoleExpiredError)
    expect((refused as ConsoleExpiredError).idleMs).toBeGreaterThan(3_600_000)
    expect(made).toHaveLength(3)
    await run('writing', 'idle')
    expect(made).toHaveLength(4)
    expect(tabs.state('l', 'writing').expired).toBe(false)

    // a failed transaction is one too; closing the tab or logging out forgets the news
    await run('failed', 'failed')
    await run('closed', 'open')
    now += 3_601_000
    tabs.evictIdle()
    expect(tabs.state('l', 'failed').expired).toBe(true)
    expect(tabs.close('l', 'closed')).toBe(false)
    expect(tabs.state('l', 'closed').expired).toBe(false)
    tabs.dropLogin('l')
    expect(tabs.state('l', 'failed').expired).toBe(false)
    ;(await tabs.take('l', 'failed', 'db', open)).done()
  })

  it('at the limit of a login a tab without a transaction makes room first', async () => {
    let now = 0
    const tabs = new ConsoleSessions({ perLogin: 2, now: () => now })
    const open = async () => fakeSession()
    ;(await tabs.take('l', 'old-open', 'db', open)).done('open')
    now += 1
    ;(await tabs.take('l', 'newer-idle', 'db', open)).done('idle')
    now += 1
    ;(await tabs.take('l', 'third', 'db', open)).done('open')
    expect(tabs.state('l', 'old-open').alive).toBe(true)
    expect(tabs.state('l', 'newer-idle')).toMatchObject({ alive: false, expired: false })
    // only transactions left: the quietest goes, and its tab is told
    now += 1
    ;(await tabs.take('l', 'fourth', 'db', open)).done()
    expect(tabs.state('l', 'old-open')).toMatchObject({ alive: false, expired: true })
    await expect(tabs.take('l', 'old-open', 'db', open)).rejects.toBeInstanceOf(ConsoleExpiredError)
  })

  it('lends a tab its own session for a read between runs, and a run waits for the read', async () => {
    const tabs = new ConsoleSessions()
    const open = async () => fakeSession()
    // nothing is opened for a read: a tab without a session reads on a pooled one
    expect(tabs.borrow('l', 'tab', 'db')).toBeNull()
    const run = await tabs.take('l', 'tab', 'db', open)
    // not while the tab runs something, and not for another scope or login
    expect(tabs.borrow('l', 'tab', 'db')).toBeNull()
    run.done('open')
    expect(tabs.borrow('l', 'tab', 'other')).toBeNull()
    expect(tabs.borrow('someone', 'tab', 'db')).toBeNull()
    const read = tabs.borrow('l', 'tab', 'db')
    expect(read?.session).toBe(run.session)
    // one read at a time
    expect(tabs.borrow('l', 'tab', 'db')).toBeNull()
    let taken = false
    const next = tabs.take('l', 'tab', 'db', open).then((t) => {
      taken = true
      return t
    })
    await Promise.resolve()
    expect(taken).toBe(false)
    read?.done()
    const again = await next
    expect(again.session).toBe(run.session)
    // the read left the state of the session as the run had left it
    again.done('open')
    expect(tabs.state('l', 'tab').transaction).toBe('open')
    // a session whose connection is gone is not lent
    ;(again.session as { lost?: boolean }).lost = true
    expect(tabs.borrow('l', 'tab', 'db')).toBeNull()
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
