import { afterEach, describe, expect, it } from 'vitest'
import { type PgApp, pgApp, pgConfig } from './support.ts'

/**
 * What the shell keeps per user on a PostgreSQL server: Settings, the console's options and the
 * theme. A server of another engine than MySQL has no configuration storage, so they are kept in
 * the local store (DataDir) or the session, and the database is never asked for them.
 */
// biome-ignore lint/suspicious/noExplicitAny: loosely typed API payloads in tests
type Json = Record<string, any>

/** What a browser would post for the form as displayed, with a few fields changed. */
function posted(formSet: Json, changes: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {}
  for (const form of formSet.forms as Json[]) {
    for (const item of form.items as Json[]) {
      if (item.kind !== 'field') continue
      const f = item.field as Json
      if (f.type === 'checkbox') {
        if (f.value === true) out[f.id] = 'on'
      } else if (f.type === 'select') {
        const opts = f.options as Json[]
        out[f.id] = opts.some((o) => o.value === f.value) ? f.value : (opts[0]?.value ?? '')
      } else out[f.id] = String(f.value)
    }
  }
  return { ...out, ...changes }
}

async function saveMainPanel(app: PgApp, changes: Record<string, string>) {
  const form = await app.get('/api/servers/1/preferences/forms/main-panel')
  expect(form.status).toBe(200)
  return app.post('/api/servers/1/preferences/forms/main-panel', {
    values: posted((form.json as Json).formSet, changes),
  })
}

let t: PgApp | undefined
afterEach(async () => {
  await t?.close()
  t = undefined
})

describe('user preferences on a PostgreSQL server', () => {
  it('are kept for the session without a data directory, and applied to the client configuration', async () => {
    t = pgApp()
    await t.loginAs('test')
    const manage = await t.get('/api/servers/1/preferences/manage')
    expect(manage.status).toBe(200)
    expect(manage.json).toMatchObject({ storage: 'session', hasConfigStorage: false })

    const form = await t.get('/api/servers/1/preferences/forms/main-panel')
    expect(form.status).toBe(200)
    expect((await t.get('/api/meta/config-public')).json.MaxRows).toBe(25)
    const saved = await saveMainPanel(t, { MaxRows: '50' })
    expect(saved.status).toBe(200)
    expect(saved.json).toMatchObject({ saved: true })
    expect((await t.get('/api/meta/config-public')).json.MaxRows).toBe(50)

    // another session of the same login starts from the configuration
    const other = pgApp()
    try {
      await other.loginAs('test')
      expect((await other.get('/api/meta/config-public')).json.MaxRows).toBe(25)
    } finally {
      await other.close()
    }
  })

  it('are kept in the local store with a data directory: per login, across sessions', async () => {
    const cfg = pgConfig({}, {})
    const withStore = { ...cfg, DataDir: ':memory:' }
    t = pgApp(withStore)
    await t.loginAs('test')
    expect((await t.get('/api/servers/1/preferences/manage')).json).toMatchObject({
      storage: 'local',
      hasConfigStorage: true,
    })
    const saved = await saveMainPanel(t, { MaxRows: '100' })
    expect(saved.json).toMatchObject({ saved: true })

    const again = pgApp(withStore)
    try {
      await again.loginAs('test')
      expect((await again.get('/api/meta/config-public')).json.MaxRows).toBe(100)
      // another login of the same server has its own
      await again.post('/api/auth/logout')
      await again.loginAs('super')
      expect((await again.get('/api/meta/config-public')).json.MaxRows).toBe(25)
    } finally {
      // leave the shared in-memory store as it was found
      await t.post('/api/servers/1/preferences/manage/reset')
      await again.close()
    }
  })

  it('refuse a value a form does not take, as on a MySQL server', async () => {
    t = pgApp()
    await t.loginAs('test')
    const bad = await saveMainPanel(t, { MaxRows: '0' })
    expect(bad.status).toBe(200)
    expect(bad.json.saved).toBe(false)
    expect((await t.get('/api/meta/config-public')).json.MaxRows).toBe(25)
    expect((await t.get('/api/servers/1/preferences/forms/nonsense')).status).toBe(400)
  })

  it('offer two-factor authentication only where the storage lasts', async () => {
    t = pgApp()
    await t.loginAs('test')
    const status = await t.get('/api/servers/1/preferences/two-factor')
    expect(status.status).toBe(200)
    expect(status.json.enabled).toBe(false)
  })
})

describe('the console options and the theme on a PostgreSQL server', () => {
  it('reads the console configuration without a MySQL lint context and stores an option', async () => {
    t = pgApp()
    await t.loginAs('test')
    const config = await t.get('/api/servers/1/console/config')
    expect(config.status).toBe(200)
    expect(config.json.settings).toMatchObject({ Mode: 'info', EnterExecutes: false, StartHistory: false })
    expect(config.json.server).toEqual({ versionInt: 0, isMariaDb: false, sqlMode: '' })
    expect(
      (await t.post('/api/servers/1/console/config', { key: 'EnterExecutes', value: 'true' })).status,
    ).toBe(200)
    expect((await t.post('/api/servers/1/console/config', { key: 'Mode', value: 'show' })).status).toBe(200)
    expect((await t.get('/api/servers/1/console/config')).json.settings).toMatchObject({
      Mode: 'show',
      EnterExecutes: true,
    })
    expect((await t.post('/api/servers/1/console/config', { key: 'Nonsense', value: 'x' })).status).toBe(400)
  })

  it('stores the chosen theme in the preferences', async () => {
    t = pgApp()
    await t.loginAs('test')
    const set = await t.post('/api/servers/1/themes/set', { theme: 'metro' })
    expect(set.status).toBe(200)
    expect(set.json).toEqual({ ok: true })
    expect((await t.get('/api/meta/config-public')).json.ThemeDefault).toBe('metro')
  })

  it('still answers UNSUPPORTED for what belongs to the MySQL pages', async () => {
    t = pgApp()
    await t.loginAs('test')
    // the SQL history is not one of them: it is kept in the local store on every engine (1.4.0)
    for (const path of [
      '/api/servers/1/home',
      '/api/servers/1/console/nothing',
    ]) {
      const r = await t.get(path)
      expect([path, r.status]).toEqual([path, 404])
    }
  })
})
