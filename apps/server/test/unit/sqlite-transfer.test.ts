import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { resolveConfig } from '@bettermyadmin/config'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { encodeSignonSession } from '../../src/auth/signon.ts'
import { testApp } from '../support/app.ts'

/**
 * Export, import, the copy of a database file, maintenance and PRAGMA settings of a SQLite server
 * over the browser's API, for the people of the access rules (docs-site/sqlite.rst#sqlite-allow):
 * a file a person may not open does not exist for them on any of these paths, one they may only
 * open is copied and dumped but never written, a link out of a directory is never followed, and
 * the most specific entry decides.
 */
const SECRET = 'test-secret-test-secret-test-secret!'
let root: string

interface Person {
  user: string
  email: string
  groups?: string[]
}
const EVE: Person = { user: 'eve', email: 'eve@example.com' }
const HR: Person = { user: 'hanna', email: 'hanna@example.com', groups: ['hr'] }
const CFO: Person = { user: 'carl', email: 'cfo@example.com' }

let apps: ReturnType<typeof testApp>[] = []

// biome-ignore lint/suspicious/noExplicitAny: the tests assert on what they read
type Json = Record<string, any>
const asJson = <R extends { json: unknown }>(r: R) => r as R & { json: Json }

async function as(person: Person) {
  const t = testApp(
    resolveConfig({
      blowfish_secret: SECRET,
      DataDir: '',
      Servers: [
        {
          engine: 'sqlite',
          auth_type: 'signon',
          SignonSession: 'S',
          SignonURL: 'https://sso.example/login',
          sqlite_directories: [
            { path: join(root, 'reports'), recursive: true, read_only: false, allow: { write: '*' } },
            { path: join(root, 'reports', 'hr'), name: 'hr', allow: { open: 'group:hr' } },
          ],
          sqlite_files: [
            {
              path: join(root, 'reports', 'salaries.db'),
              name: 'salaries',
              allow: { open: 'cfo@example.com' },
            },
          ],
        },
      ],
    }),
  )
  apps.push(t)
  t.jar.set(
    'S',
    encodeSignonSession(SECRET, {
      PMA_single_signon_user: person.user,
      PMA_single_signon_password: '',
      BMA_signon_email: person.email,
      ...(person.groups !== undefined ? { BMA_signon_groups: person.groups } : {}),
    }),
  )
  // a page load signs on from the session the sign-on service wrote
  await t.req('GET', '/s/1/')
  const state = await t.req('GET', '/api/auth/state')
  expect(state.json, JSON.stringify(state.json)).toMatchObject({ authenticated: true })
  const api = (path: string) => `/api/servers/1${path}`
  const db = (name: string) => `/databases/${encodeURIComponent(name)}`
  return {
    t,
    get: async (path: string) => asJson(await t.req('GET', api(path))),
    post: async (path: string, body?: unknown) => asJson(await t.req('POST', api(path), body)),
    /** The ticket of an export, then the file: status and bytes of each. */
    async download(name: string, job: Record<string, unknown>) {
      const ticket = await t.req('POST', api(`${db(name)}/export`), job)
      if (ticket.status !== 200) return { ticket, file: null }
      const file = await t.req('GET', api(`/transfer/download/${ticket.json.id as string}`))
      return { ticket, file }
    },
    importScript: (name: string, script: string) =>
      t.req('POST', api(`${db(name)}/import`), new TextEncoder().encode(script)),
    db,
  }
}

const count = (file: string, sql: string) => {
  const d = new DatabaseSync(join(root, file), { readOnly: true })
  try {
    return (d.prepare(sql).get() as { n: number }).n
  } finally {
    d.close()
  }
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'bma-sqlite-transfer-'))
  for (const d of ['reports/hr', 'outside']) mkdirSync(join(root, d), { recursive: true })
  const make = (file: string, sql: string) => {
    const d = new DatabaseSync(join(root, file))
    d.exec(sql)
    d.close()
  }
  make(
    'reports/main.db',
    "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('a'), ('b')",
  )
  make('reports/hr/staff.db', "CREATE TABLE staff (name TEXT); INSERT INTO staff VALUES ('ann')")
  make('reports/salaries.db', 'CREATE TABLE pay (amount REAL); INSERT INTO pay VALUES (22.05)')
  make('outside/secret.db', 'CREATE TABLE secret (x); INSERT INTO secret VALUES (42)')
  symlinkSync(join(root, 'outside', 'secret.db'), join(root, 'reports', 'link.db'))
})
afterEach(async () => {
  for (const t of apps) {
    await t.deps.engines.closeAll()
    await t.close()
  }
  apps = []
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('the transfer options follow the person and the file', () => {
  it('a writable file: dump, import, CSV and the file; a read-only one: no import', async () => {
    const eve = await as(EVE)
    const rw = (await eve.get(`${eve.db('main.db')}/transfer/options`)).json
    expect(rw.dump).not.toBeNull()
    expect(rw.import).not.toBeNull()
    expect(rw.file).toEqual({ extension: 'sqlite', mimeType: 'application/vnd.sqlite3' })
    expect(
      (rw.bulk as { id: string; exportOnly?: boolean }[]).find((f) => f.id === 'csv')?.exportOnly,
    ).toBeUndefined()
    const hr = await as(HR)
    const ro = (await hr.get(`${hr.db('hr/staff.db')}/transfer/options`)).json
    expect(ro.dump).not.toBeNull()
    expect(ro.file).not.toBeNull()
    expect(ro.import).toBeNull()
  })

  it('the tabs of a database say the same', async () => {
    const eve = await as(EVE)
    const tabs = (await eve.get(`${eve.db('main.db')}/scope`)).json.tabs.map((x: { key: string }) => x.key)
    expect(tabs).toEqual(expect.arrayContaining(['export', 'import', 'operation', 'engine-settings']))
    const hr = await as(HR)
    const ro = (await hr.get(`${hr.db('hr/staff.db')}/scope`)).json.tabs.map((x: { key: string }) => x.key)
    expect(ro).toEqual(expect.arrayContaining(['export', 'operation', 'engine-settings']))
    expect(ro).not.toContain('import')
    // the settings of a SQLite server are of its files: none at the server
    const server = asJson(await eve.t.req('GET', '/api/servers/1/server-scope')).json
    expect(server.neutral?.adminTabs ?? []).not.toContain('engine-settings')
  })
})

describe('the copy of a database file', () => {
  it('is downloaded by whoever may open the file, as a SQLite file of the same contents', async () => {
    const eve = await as(EVE)
    const { ticket, file } = await eve.download('main.db', { kind: 'file' })
    expect(ticket.status).toBe(200)
    expect(ticket.json.filename).toMatch(/\.sqlite$/)
    expect(file?.status).toBe(200)
    expect(file?.res.headers.get('content-type')).toBe('application/vnd.sqlite3')
    expect(
      Buffer.from(file?.bytes ?? [])
        .subarray(0, 16)
        .toString('latin1'),
    ).toBe('SQLite format 3\0')
    const copy = join(root, 'copy.sqlite')
    writeFileSync(copy, file?.bytes ?? new Uint8Array())
    const d = new DatabaseSync(copy, { readOnly: true })
    expect(d.prepare('SELECT group_concat(v) AS v FROM t').get()).toEqual({ v: 'a,b' })
    d.close()
    // compressed as every export is
    const gz = await eve.download('main.db', { kind: 'file', compression: 'gzip' })
    if (gz.ticket.status === 200) expect(gz.file?.bytes[0]).toBe(0x1f)
  })

  it('a read-only file too, for the one person the narrowest entry names', async () => {
    const cfo = await as(CFO)
    const { file } = await cfo.download('salaries', { kind: 'file' })
    expect(file?.status).toBe(200)
    const hr = await as(HR)
    expect((await hr.download('hr/staff.db', { kind: 'file' })).file?.status).toBe(200)
  })

  it('a hidden file, a link out of the directory and a file by a name the narrower entry replaces are not there', async () => {
    const eve = await as(EVE)
    for (const name of ['salaries', 'salaries.db', 'hr/staff.db', 'link.db', '../outside/secret.db']) {
      const { ticket, file } = await eve.download(name, { kind: 'file' })
      expect([ticket.status, file?.status ?? null], name).not.toContain(200)
    }
    const cfo = await as(CFO)
    expect((await cfo.download('hr/staff.db', { kind: 'file' })).ticket.status).not.toBe(200)
  })

  it('a ticket is for the session that asked for it', async () => {
    const eve = await as(EVE)
    const ticket = await eve.t.req('POST', `/api/servers/1${eve.db('main.db')}/export`, { kind: 'file' })
    const other = await as(EVE)
    const stolen = await other.t.req('GET', `/api/servers/1/transfer/download/${ticket.json.id as string}`)
    expect(stolen.status).toBe(404)
  })
})

describe('the script of a database', () => {
  it('is dumped for a reader and loads back for a writer, all or nothing', async () => {
    const cfo = await as(CFO)
    const dump = await cfo.download('salaries', { kind: 'dump' })
    expect(dump.file?.status).toBe(200)
    expect(dump.file?.text).toContain('INSERT INTO "pay" VALUES(22.05);')
    const eve = await as(EVE)
    const ok = await eve.importScript(
      'main.db',
      "INSERT INTO t (v) VALUES ('c');\nINSERT INTO t (v) VALUES ('d');",
    )
    expect(ok.text).toMatch(/"type":"done","ok":true/)
    expect(count('reports/main.db', 'SELECT count(*) AS n FROM t')).toBe(4)
    const bad = await eve.importScript(
      'main.db',
      "INSERT INTO t (v) VALUES ('e');\nINSERT INTO t (id) VALUES (1);",
    )
    expect(bad.text).toMatch(/"type":"issue","line":2/)
    expect(count('reports/main.db', 'SELECT count(*) AS n FROM t')).toBe(4)
  })

  it('reaches no other file: ATTACH by the rules, hidden files not at all, VACUUM INTO never', async () => {
    const eve = await as(EVE)
    const attach = await eve.importScript(
      'main.db',
      "ATTACH 'salaries' AS s;\nINSERT INTO t (v) SELECT amount FROM s.pay;",
    )
    expect(attach.text).toMatch(/"type":"issue"/)
    const into = await eve.importScript('main.db', `VACUUM INTO '${join(root, 'stolen.db')}';`)
    expect(into.text).toMatch(/"type":"issue"/)
    expect(() => readFileSync(join(root, 'stolen.db'))).toThrow()
    expect(count('reports/main.db', 'SELECT count(*) AS n FROM t')).toBe(4)
  })

  it('nothing is imported into a file the person may only open, nor one they cannot see', async () => {
    const hr = await as(HR)
    const refused = await hr.importScript('hr/staff.db', "INSERT INTO staff VALUES ('x');")
    expect(refused.status).not.toBe(200)
    expect(count('reports/hr/staff.db', 'SELECT count(*) AS n FROM staff')).toBe(1)
    const eve = await as(EVE)
    expect((await eve.importScript('salaries', 'DELETE FROM pay;')).status).toBe(404)
    // a link is refused, whatever it points at
    expect((await eve.importScript('link.db', 'DELETE FROM secret;')).status).toBe(403)
    expect(count('outside/secret.db', 'SELECT count(*) AS n FROM secret')).toBe(1)
    expect(count('reports/salaries.db', 'SELECT count(*) AS n FROM pay')).toBe(1)
  })

  it('CSV comes in for a writer only', async () => {
    const eve = await as(EVE)
    const path = `/api/servers/1${eve.db('main.db')}/schemas/main/tables/t/import?format=csv`
    const ok = await eve.t.req('POST', path, new TextEncoder().encode('id,v\n10,ten\n11,eleven\n'))
    expect(ok.json).toEqual({ records: 2, skipped: 0 })
    const hr = await as(HR)
    const ro = await hr.t.req(
      'POST',
      `/api/servers/1${hr.db('hr/staff.db')}/schemas/main/tables/staff/import?format=csv`,
      new TextEncoder().encode('name\nzed\n'),
    )
    expect(ro.status).not.toBe(200)
    expect(count('reports/hr/staff.db', 'SELECT count(*) AS n FROM staff')).toBe(1)
  })
})

describe('maintenance and settings', () => {
  it('a reader checks, a writer also rebuilds', async () => {
    const hr = await as(HR)
    const ref = { ref: [{ kind: 'database', name: 'hr/staff.db' }] }
    const ops = (await hr.post(`${hr.db('hr/staff.db')}/maintenance/operations`, ref)).json.operations
    expect(ops.map((o: { id: string }) => o.id)).toEqual([
      'integrity_check',
      'quick_check',
      'foreign_key_check',
    ])
    const check = await hr.post(`${hr.db('hr/staff.db')}/maintenance/run`, {
      ...ref,
      operation: 'integrity_check',
    })
    expect(check.json).toMatchObject({ ok: true, table: { rows: [['ok']] } })
    const vacuum = await hr.post(`${hr.db('hr/staff.db')}/maintenance/run`, { ...ref, operation: 'vacuum' })
    expect(vacuum.status).not.toBe(200)
    const eve = await as(EVE)
    const mine = { ref: [{ kind: 'database', name: 'main.db' }] }
    const run = await eve.post(`${eve.db('main.db')}/maintenance/run`, { ...mine, operation: 'vacuum' })
    expect(run.json).toMatchObject({ ok: true, statement: { text: 'VACUUM "main"' } })
  })

  it('PRAGMA values: shown to a reader, changed by a writer', async () => {
    const eve = await as(EVE)
    const list = (await eve.get(`${eve.db('main.db')}/settings`)).json
    expect(list.scopes).toEqual(['system'])
    expect(list.settings.find((s: { name: string }) => s.name === 'user_version')).toMatchObject({
      editable: true,
    })
    const set = await eve.post(`${eve.db('main.db')}/settings/apply`, { name: 'user_version', value: '5' })
    expect(set.json.statements[0].text).toBe('PRAGMA main.user_version = 5')
    expect(count('reports/main.db', 'SELECT user_version AS n FROM pragma_user_version')).toBe(5)
    const hr = await as(HR)
    const ro = (await hr.get(`${hr.db('hr/staff.db')}/settings`)).json
    expect(ro.scopes).toEqual([])
    const refused = await hr.post(`${hr.db('hr/staff.db')}/settings/apply`, {
      name: 'user_version',
      value: '5',
    })
    expect(refused.status).not.toBe(200)
    expect(count('reports/hr/staff.db', 'SELECT user_version AS n FROM pragma_user_version')).toBe(0)
  })
})
