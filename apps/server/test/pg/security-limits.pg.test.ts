import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { setup } from './security-support.ts'
import { type Json, type PgApp, admin, connectionsOf, pgApp, pgConfig, q, unique, until } from './support.ts'

/**
 * Security review (docs/architecture/21-neutral-api-security-review.md), areas 5, 6 and 7:
 * where a secret may be read, what one login can make the server hold or do at once, and what a
 * malformed request gets for an answer.
 */
const LANG = 'sql:postgresql'
const APP = unique('app')

let db: string
let dbPath: string
let t: PgApp

const run = (app: PgApp, text: string, more: Json = {}) =>
  app.post(`${dbPath}/execute`, { query: { language: LANG, text }, ...more })
const active = async (like: string, app = APP) =>
  (
    await admin(
      "SELECT count(*)::text FROM pg_stat_activity WHERE application_name = $1 AND query LIKE $2 AND state <> 'idle'",
      [app, like],
    )
  )[0]?.[0]
const cookie = (app: PgApp) => [...app.jar].map(([k, v]) => `${k}=${v}`).join('; ')
const events = (text: string): Json[] =>
  text
    .trim()
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Json)

beforeAll(async () => {
  db = await createDatabase('sec_limits')
  dbPath = `/api/servers/1/databases/${db}`
  await setup(
    [
      'CREATE TABLE public.t (id int PRIMARY KEY, v text)',
      "INSERT INTO public.t VALUES (1, 'one'), (2, 'two')",
    ],
    db,
  )
  t = pgApp(pgConfig({ application_name: APP }))
  expect((await t.loginAs('super')).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await dropCreatedDatabases()
})

describe('secrets', () => {
  it('a password of a role is in no answer, no header, no error and no statement log', async () => {
    const lines: string[] = []
    const spy = vi
      .spyOn(console, 'error')
      .mockImplementation((...a: unknown[]) => void lines.push(a.join(' ')))
    const app = pgApp(pgConfig({}, { DBG: { sql: true, sqllog: true } }))
    const role = unique('sr')
    const passwords = ['Secr3t-Created-xyz', 'Secr3t-Altered-xyz', 'Secr3t-Own-xyz', "Secr3t'Quoted-xyz"]
    const seen: string[] = []
    const scan = (what: string, r: { json: Json; text: string; res: Response }) => {
      const headers: string[] = []
      r.res.headers.forEach((v, k) => {
        try {
          headers.push(`${k}: ${decodeURIComponent(v)}`)
        } catch {
          headers.push(`${k}: ${v}`)
        }
      })
      const all = `${JSON.stringify(r.json)}${r.text}${headers.join('\n')}`
      for (const secret of [...passwords, 'SCRAM-SHA-256$', 'md5']) {
        if (secret === 'md5' ? /\bmd5[0-9a-f]{32}\b/.test(all) : all.includes(secret))
          seen.push(`${what}: ${secret}`)
      }
    }
    try {
      await app.loginAs('super')
      const create = { kind: 'create-role', role: { name: role, login: true, password: passwords[0] } }
      scan('preview', await app.post('/api/servers/1/accounts/changes/preview', { change: create }))
      scan('create', await app.post('/api/servers/1/accounts/changes', { change: create }))
      // the same again fails on the server: the error names the statement, not the password
      const again = await app.post('/api/servers/1/accounts/changes', { change: create })
      expect(again.status).toBe(409)
      scan('create again', again)
      for (const password of [passwords[1], passwords[3]]) {
        const alter = { kind: 'alter-role', name: role, change: { password } }
        scan('alter preview', await app.post('/api/servers/1/accounts/changes/preview', { change: alter }))
        scan('alter', await app.post('/api/servers/1/accounts/changes', { change: alter }))
      }
      // an alter that fails: a role that is not there
      scan(
        'alter missing',
        await app.post('/api/servers/1/accounts/changes', {
          change: { kind: 'alter-role', name: `${role}_missing`, change: { password: passwords[1] } },
        }),
      )
      scan('accounts', await app.get('/api/servers/1/accounts'))
      scan('account', await app.get(`/api/servers/1/accounts/one${q({ name: role })}`))
      scan('activity', await app.get('/api/servers/1/activity'))
      // the role changes its own
      const own = pgApp(pgConfig({}, { DBG: { sql: true, sqllog: true } }))
      try {
        await own.get('/api/auth/state')
        const login = await own.post('/api/auth/login', { server: 1, username: role, password: passwords[3] })
        expect(login.status).toBe(200)
        scan('login', login)
        scan(
          'own password',
          await own.post('/api/servers/1/accounts/own-password', { password: passwords[2] }),
        )
        scan('activity after', await own.get('/api/servers/1/activity'))
      } finally {
        await own.close()
      }
      // what the server itself kept of the statements: pg_stat_activity's last query of our backends
      const last = await admin('SELECT query FROM pg_stat_activity WHERE query LIKE $1', [`%${role}%`])
      for (const [text] of last) {
        for (const secret of passwords)
          if ((text ?? '').includes(secret)) seen.push(`pg_stat_activity: ${secret}`)
      }
      for (const line of lines) {
        for (const secret of [...passwords, 'SCRAM-SHA-256$'])
          if (line.includes(secret)) seen.push(`sqllog: ${secret}`)
      }
      // the log did see the statements, with the operand hidden
      expect(
        lines.some((l) => l.includes(`CREATE ROLE "${role}"`) && l.includes("PASSWORD '********'")),
      ).toBe(true)
      expect(seen).toEqual([])
      expect((await admin('SELECT rolpassword FROM pg_authid WHERE rolname = $1', [role]))[0]?.[0]).toMatch(
        /^SCRAM-SHA-256\$/,
      )
    } finally {
      spy.mockRestore()
      await app.close()
      await setup([`DROP ROLE IF EXISTS ${role}`]).catch(() => {})
    }
  })

  // DEFECT S-15 (low): a statement typed in the console is written to the DBG sqllog as it was
  // typed, so `ALTER ROLE … PASSWORD '…'` and `CREATE USER MAPPING … OPTIONS (password '…')` put
  // the password in the server's error output, where the statements the application builds itself
  // are logged with the operand hidden. Fix: pass console statements through the same redaction as
  // role-sql.ts before they are recorded (engines/http.ts statementLog): mask the literal after
  // PASSWORD and the values of `password` / `passfile` / `sslpassword` options.
  it('a password typed in the console is not written to the statement log', async () => {
    const lines: string[] = []
    const spy = vi
      .spyOn(console, 'error')
      .mockImplementation((...a: unknown[]) => void lines.push(a.join(' ')))
    const app = pgApp(pgConfig({}, { DBG: { sql: true, sqllog: true } }))
    const role = unique('sc')
    try {
      await app.loginAs('super')
      await app.post(`${dbPath}/execute`, {
        query: { language: LANG, text: `CREATE ROLE ${role} PASSWORD 'Console-Secr3t-xyz'` },
      })
      expect(lines.some((l) => l.includes(role))).toBe(true)
      expect(lines.filter((l) => l.includes('Console-Secr3t-xyz'))).toEqual([])
    } finally {
      spy.mockRestore()
      await app.close()
      await setup([`DROP ROLE IF EXISTS ${role}`]).catch(() => {})
    }
  })

  it('the login password is in no cookie, session answer or statement of the server', async () => {
    const role = unique('lg')
    const password = 'Login-Secr3t-xyz'
    await setup([`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`])
    const app = pgApp()
    try {
      await app.get('/api/auth/state')
      const login = await app.post('/api/auth/login', { server: 1, username: role, password })
      expect(login.status).toBe(200)
      const b64 = Buffer.from(password).toString('base64').replace(/=+$/, '')
      for (const r of [login, await app.get('/api/auth/state'), await app.get('/api/servers/1')]) {
        const all = `${JSON.stringify(r.json)}${r.res.headers.getSetCookie().join('\n')}`
        expect(all).not.toContain(password)
        expect(all).not.toContain(b64)
      }
      expect([...app.jar.values()].join('\n')).not.toContain(password)
      // a wrong password is not echoed either
      const other = pgApp()
      await other.get('/api/auth/state')
      const wrong = await other.post('/api/auth/login', {
        server: 1,
        username: role,
        password: 'Wrong-Secr3t-xyz',
      })
      expect(wrong.status).toBeGreaterThanOrEqual(400)
      expect(JSON.stringify(wrong.json)).not.toContain('Wrong-Secr3t-xyz')
      await other.close()
    } finally {
      await app.close()
      await setup([`DROP ROLE IF EXISTS ${role}`]).catch(() => {})
    }
  })

  it('the password of a user mapping and of a subscription is shown by the definition only', async () => {
    const made = await setup(
      [
        'CREATE EXTENSION IF NOT EXISTS postgres_fdw',
        "CREATE SERVER sec_srv FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'h.example', dbname 'd')",
        "CREATE USER MAPPING FOR postgres SERVER sec_srv OPTIONS (user 'u', password 'fdw-secret-xyz')",
        `CREATE SUBSCRIPTION sec_sub CONNECTION 'host=h.example dbname=d user=u password=sub-secret-xyz'
           PUBLICATION p WITH (connect = false, enabled = false, create_slot = false, slot_name = NONE)`,
      ],
      db,
    ).then(
      () => true,
      () => false,
    )
    // an image without postgres_fdw has nothing to show
    if (!made) return
    try {
      const hits: string[] = []
      const scan = (what: string, r: { json: Json; text: string }) => {
        const all = JSON.stringify(r.json) + r.text
        for (const secret of ['fdw-secret-xyz', 'sub-secret-xyz'])
          if (all.includes(secret)) hits.push(`${what}: ${secret}`)
      }
      const kinds = await t.get(`${dbPath}/objects/kinds`)
      for (const k of kinds.json.kinds as Json[]) {
        const list = await t.post(`${dbPath}/objects/list`, {
          parent: [{ kind: 'database', name: db }],
          kind: k.kind,
        })
        scan(`list ${k.kind}`, list)
        for (const o of (list.json.objects as Json[] | undefined) ?? []) {
          if (o.ref?.path === undefined) continue
          scan(`properties ${k.kind}`, await t.post(`${dbPath}/objects/properties`, { ref: o.ref.path }))
        }
      }
      scan('replication', await t.get(`${dbPath}/replication`))
      scan('replication of the server', await t.get('/api/servers/1/replication'))
      scan(
        'tree',
        await t.get(`/api/servers/1/tree${q({ parent: [{ kind: 'database', name: db }], limit: 1000 })}`),
      )
      scan(
        'search',
        await t.get(`/api/servers/1/search${q({ scope: [{ kind: 'database', name: db }], text: 'sec_' })}`),
      )
      scan('status', await t.get('/api/servers/1/status'))
      scan('activity', await t.get('/api/servers/1/activity'))
      expect(hits).toEqual([])
      // the script of the database is pg_dump's: a superuser reads the options there, as with pg_dump
      const def = await t.get(`${dbPath}/definition`)
      expect(def.status).toBe(200)
    } finally {
      await setup(['DROP SUBSCRIPTION IF EXISTS sec_sub', 'DROP SERVER IF EXISTS sec_srv CASCADE'], db).catch(
        () => {},
      )
    }
  })
})

// The huge results below call generate_series in the select list, where the server makes one row
// at a time. In FROM it is a function scan, which first writes the whole series to temporary files
// (4 GB for 200 million numbers) whether anyone reads it or not, and can fill the disk of the
// machine the tests run on.
describe('what one request may cost', () => {
  it('a result of millions of rows is read a page at a time', async () => {
    const started = Date.now()
    const r = await run(
      t,
      'SELECT g, repeat(md5(g::text), 30) AS pad FROM (SELECT generate_series(1, 50000000) AS g) s',
      {
        limit: 50,
      },
    )
    expect(r.status).toBe(200)
    expect(r.json.statements[0].rows.length).toBe(50)
    expect(r.json.statements[0].hasMore).toBe(true)
    expect(Date.now() - started).toBeLessThan(15_000)
    // a statement that cannot be paged by rewriting is cut at the limit all the same
    const show = await run(t, 'SHOW ALL', { limit: 5 })
    expect(show.json.statements[0].rows.length).toBe(5)
    expect(show.json.statements[0].hasMore).toBe(true)
    // the limit of the request has a bound of its own
    expect((await run(t, 'SELECT 1', { limit: 100_001 })).status).toBe(400)
    expect((await run(t, 'SELECT 1', { limit: 0 })).status).toBe(400)
    expect((await run(t, 'SELECT 1', { offset: -1 })).status).toBe(400)
  })

  it('a browse page cuts long values where it is asked to', async () => {
    await setup(["INSERT INTO public.t VALUES (10, repeat('y', 3000000))"], db)
    const r = await t.post(`${dbPath}/schemas/public/tables/t/browse`, {
      truncate: 100,
      filter: { field: ['id'], op: 'eq', value: '10' },
    })
    expect(r.status).toBe(200)
    expect(JSON.stringify(r.json).length).toBeLessThan(20_000)
    await admin('DELETE FROM public.t WHERE id = 10', undefined, db)
  })

  // DEFECT S-06 (medium): the console returns every cell in full. One `SELECT repeat('x', n)` (or a
  // bytea, a json document, lo_get) makes the server hold the value several times over (the
  // driver's row, the cell, the JSON text) and send all of it: 20 MB here, up to 1 GB a value on
  // the server's side, per request, in a process that serves every login. `limit` bounds rows, not
  // bytes, and EngineExecuteRequest has no `truncate` as the browse request has.
  // Fix: give execute the `truncate` of browse with a default from the configuration (phpMyAdmin:
  // LimitChars / the blob placeholders), mark a cut cell, and stop reading a result whose encoded
  // size passes a configured bound (hasMore with a reason) in engines/execute.ts.
  it('the console does not answer with a cell of tens of megabytes in full', async () => {
    const r = await run(t, "SELECT repeat('x', 20000000) AS c")
    expect(r.status).toBe(200)
    expect(JSON.stringify(r.json).length).toBeLessThan(5_000_000)
  })

  it('values nested thousands of levels deep are data, in jsonb, json and arrays', async () => {
    const r = await run(
      t,
      `SELECT (repeat('[', 5000) || repeat(']', 5000))::jsonb AS j,
              (repeat('{"a":', 3000) || '1' || repeat('}', 3000))::json AS k,
              array_fill(1, ARRAY[1,1,1,1,1,1]) AS a,
              repeat('(', 100000) AS p`,
    )
    expect(r.status).toBe(200)
    expect(r.json.statements[0].error).toBeNull()
    expect(r.json.statements[0].rows.length).toBe(1)
    // and as the value of an edit and of a filter
    const edit = await t.post(`${dbPath}/schemas/public/tables/t/browse`, {
      filter: { field: ['v'], op: 'eq', value: '['.repeat(100_000) },
    })
    expect(edit.status).toBe(200)
  })

  it('notices and errors with control characters and markup are returned as the text they are', async () => {
    const r = await run(
      t,
      `DO $$ BEGIN
         RAISE NOTICE '<img src=x onerror=alert(1)>%[31m%', chr(27), chr(7);
         RAISE WARNING '%', E'line1\\r\\nline2\\u2028</script><script>alert(2)</script>';
         RAISE EXCEPTION '<script>alert(3)</script> %', chr(27) USING HINT = '<b>hint</b>', DETAIL = '<i>detail</i>';
       END $$`,
    )
    expect(r.status).toBe(200)
    expect(r.res.headers.get('content-type')).toMatch(/^application\/json/)
    expect(r.res.headers.get('x-content-type-options')).toBe('nosniff')
    const s = r.json.statements[0] as Json
    expect(s.notices.map((n: Json) => n.message)).toEqual([
      '<img src=x onerror=alert(1)>\u001b[31m\u0007',
      'line1\r\nline2 </script><script>alert(2)</script>',
    ])
    expect(s.error.message).toBe('<script>alert(3)</script> \u001b')
    expect(s.error.hint).toBe('<b>hint</b>')
    expect(s.error.detail).toBe('<i>detail</i>')
    // an error of the request itself is an envelope too, with the same headers
    const bad = await run(t, 'SELECT 1', { limit: '<script>' })
    expect(bad.status).toBe(400)
    expect(bad.res.headers.get('content-type')).toMatch(/^application\/json/)
  })

  // DEFECT S-07 (low): ExecTimeLimit bounds imports and exports (routes/engine-transfer.ts,
  // dedicated()) but no other route: a console statement, a browse with a raw filter, an EXPLAIN
  // ANALYZE or a maintenance operation runs for as long as the server lets it, holding one of the
  // four pooled connections of the login (or a tab's). With S-01 the statement survives the logout.
  // Fix: apply the limit as the abort signal of execute / browse / explain / maintenance (the
  // signal is already passed down in engines/execute.ts), or document that the limit is the
  // server's statement_timeout and set it on the session when ExecTimeLimit > 0.
  it('a console statement is ended by ExecTimeLimit, as a script of an import is', async () => {
    const app = pgApp(pgConfig({}, { ExecTimeLimit: 2 }))
    try {
      await app.loginAs('super')
      const started = Date.now()
      const r = await run(app, 'SELECT pg_sleep(7)')
      expect(r.status).toBeLessThan(500)
      expect(Date.now() - started).toBeLessThan(5000)
    } finally {
      await app.close()
    }
  })

  it('a request that is closed ends its statement', async () => {
    const abort = new AbortController()
    const pending = Promise.resolve(
      t.app.request(`${dbPath}/execute`, {
        method: 'POST',
        headers: {
          cookie: cookie(t),
          'content-type': 'application/json',
          'X-BMA-Token': t.jar.get('bma_token') ?? '',
        },
        body: JSON.stringify({ query: { language: LANG, text: 'SELECT pg_sleep(31)' } }),
        signal: abort.signal,
      }),
    ).catch(() => null)
    expect(await until(async () => (await active('%pg_sleep(31)%')) === '1')).toBe(true)
    abort.abort()
    expect(await until(async () => (await active('%pg_sleep(31)%')) === '0', 8000)).toBe(true)
    await pending
  })
})

describe('what one login may hold at once', () => {
  it('statements without a tab share the pool of the login: twelve at once use four connections', async () => {
    const app = unique('app')
    const one = pgApp(pgConfig({ application_name: app }))
    try {
      await one.loginAs('super')
      const all = Array.from({ length: 12 }, () => run(one, 'SELECT pg_sleep(1.2)'))
      await new Promise((r) => setTimeout(r, 700))
      expect(await connectionsOf(app)).toBeLessThanOrEqual(5)
      const answers = await Promise.all(all)
      expect(answers.every((r) => r.status === 200 && r.json.statements[0].error === null)).toBe(true)
    } finally {
      await one.close()
    }
  })

  it('idle console tabs are capped for a login: a thirteenth tab takes the place of the oldest', async () => {
    const app = unique('app')
    const one = pgApp(pgConfig({ application_name: app }))
    try {
      await one.loginAs('super')
      const statuses: number[] = []
      for (let i = 0; i < 13; i++) statuses.push((await run(one, 'SELECT 1', { tab: `tab-${i}` })).status)
      expect(statuses.every((s) => s === 200)).toBe(true)
      // eight tabs and the pool of four
      expect(await connectionsOf(app)).toBeLessThanOrEqual(12)
      // a tab that is running takes no second statement
      const slow = run(one, 'SELECT pg_sleep(1.5)', { tab: 'tab-12' })
      await new Promise((r) => setTimeout(r, 500))
      expect((await run(one, 'SELECT 1', { tab: 'tab-12' })).status).toBe(409)
      await slow
    } finally {
      await one.close()
    }
  })

  // DEFECT S-04 (medium): the cap of eight console tabs a login only evicts an idle tab. When every
  // tab of the login is busy, ConsoleSessions.take (engines/console-sessions.ts) finds nothing to
  // evict and opens the new session all the same; and because a session is only counted once
  // `open()` has answered, any number of first requests sent together pass the check at once.
  // A login that names tabs `a1 … aN`, each with a statement that sleeps, holds N backends: the cap
  // does not bound what it was written to bound, and with S-01 they outlive the logout.
  // Fix: reserve the slot before `await open()` (count pending opens), and when the login is at the
  // cap with no idle tab throw ConsoleBusyError (409) instead of opening.
  it('console tabs are capped for a login when all of them are busy', async () => {
    const app = unique('app')
    const one = pgApp(pgConfig({ application_name: app }))
    try {
      await one.loginAs('super')
      const busy = Array.from({ length: 14 }, (_, i) =>
        run(one, 'SELECT pg_sleep(1.5)', { tab: `busy-${i}` }),
      )
      await new Promise((r) => setTimeout(r, 900))
      const during = await connectionsOf(app)
      const answers = await Promise.all(busy)
      expect(answers.every((r) => r.status < 500)).toBe(true)
      // eight tabs and the pool of four
      expect(during).toBeLessThanOrEqual(12)
    } finally {
      await one.close()
    }
  })

  // DEFECT S-05 (medium): every download and every import opens a connection of its own
  // (routes/engine-transfer.ts, dedicated()) and nothing counts them: one login that fetches N
  // tickets at once holds N backends for as long as its statements run (up to ExecTimeLimit, 300 s
  // by default). max_connections of the server is 100 by default: one browser tab with a loop
  // takes every slot, for every user of the server and for the application's other logins.
  // Fix: a per-login semaphore for dedicated sessions in ServerEngines (the console's cap is 8;
  // 2–4 transfers at once is what a person does), answering 429 / CONFLICT over it, and a global
  // bound of the process.
  it('transfers are capped for a login: twelve downloads at once do not hold twelve connections', async () => {
    const app = unique('app')
    const one = pgApp(pgConfig({ application_name: app }))
    try {
      await one.loginAs('super')
      const ids: string[] = []
      for (let i = 0; i < 12; i++) {
        const ticket = await one.post(`${dbPath}/export`, {
          kind: 'bulk',
          source: { query: { language: LANG, text: 'SELECT pg_sleep(1.5)' } },
          format: 'csv',
        })
        ids.push(ticket.json.id as string)
      }
      const before = await connectionsOf(app)
      const downloads = ids.map((id) => one.get(`/api/servers/1/transfer/download/${id}`))
      await new Promise((r) => setTimeout(r, 900))
      const during = await connectionsOf(app)
      await Promise.all(downloads)
      expect(during - before).toBeLessThanOrEqual(8)
    } finally {
      await one.close()
    }
  })

  it('a download that is given up frees its backend', async () => {
    const ticket = await t.post(`${dbPath}/export`, {
      kind: 'bulk',
      source: {
        query: {
          language: LANG,
          text: 'SELECT g, repeat(md5(g::text), 20) AS pad FROM (SELECT generate_series(1, 200000000) AS g) s',
        },
      },
      format: 'csv',
    })
    expect(ticket.status).toBe(200)
    const abort = new AbortController()
    const res = await t.app.request(`/api/servers/1/transfer/download/${ticket.json.id}`, {
      headers: { cookie: cookie(t) },
      signal: abort.signal,
    })
    expect(res.status).toBe(200)
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    const first = await reader.read()
    expect(first.value?.length ?? 0).toBeGreaterThan(0)
    // the producer waits for the reader: nothing like the whole result is held by the server
    expect(await active('%200000000%')).toBe('1')
    abort.abort()
    await reader.cancel().catch(() => {})
    expect(await until(async () => (await active('%200000000%')) === '0', 8000)).toBe(true)
  })

  it('a download that is not read does not run ahead of its reader', async () => {
    const ticket = await t.post(`${dbPath}/export`, {
      kind: 'bulk',
      source: {
        query: {
          language: LANG,
          text: 'SELECT g, repeat(md5(g::text), 20) AS pad FROM (SELECT generate_series(1, 300000000) AS g) s',
        },
      },
      format: 'csv',
    })
    const abort = new AbortController()
    const res = await t.app.request(`/api/servers/1/transfer/download/${ticket.json.id}`, {
      headers: { cookie: cookie(t) },
      signal: abort.signal,
    })
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    await reader.read()
    const before = process.memoryUsage().rss
    await new Promise((r) => setTimeout(r, 2500))
    const grown = process.memoryUsage().rss - before
    abort.abort()
    await reader.cancel().catch(() => {})
    await until(async () => (await active('%300000000%')) === '0', 8000)
    // two and a half seconds of an unread 190 GB result: the server did not buffer it
    expect(grown).toBeLessThan(200 * 1024 * 1024)
  })
})

describe('a hostile file to import', () => {
  const small = () =>
    pgApp(pgConfig({ application_name: APP }, { MaxUploadSize: 1024 * 1024, ExecTimeLimit: 3 }))
  const send = async (app: PgApp, body: Uint8Array, query = '') => {
    const started = Date.now()
    const r = await app.req('POST', `${dbPath}/import${query}`, body)
    return { r, list: events(r.text), ms: Date.now() - started }
  }
  let app: PgApp
  beforeAll(async () => {
    app = small()
    await app.loginAs('super')
  })
  afterAll(async () => {
    await app?.close()
  })

  it('a gzip bomb is stopped at the decompressed limit, long before it is unpacked', async () => {
    const bomb = gzipSync(Buffer.alloc(200 * 1024 * 1024))
    expect(bomb.length).toBeLessThan(1024 * 1024)
    const before = process.memoryUsage().rss
    const { list, ms } = await send(app, bomb)
    expect(list.at(-1)).toMatchObject({ type: 'failed', error: { kind: 'too-large' } })
    expect(ms).toBeLessThan(5000)
    expect(process.memoryUsage().rss - before).toBeLessThan(150 * 1024 * 1024)
    // a bomb inside a bomb is one file to the reader: the inner one is text
    const nested = gzipSync(gzipSync(Buffer.alloc(50 * 1024 * 1024)))
    const inner = await send(app, nested)
    expect(inner.list.at(-1)?.type).toMatch(/failed|done/)
  })

  it('a file over MaxUploadSize is refused, with or without a true Content-Length', async () => {
    const big = new TextEncoder().encode(`-- ${'x'.repeat(1024 * 1024 + 10)}\nSELECT 1;\n`)
    const { r, list } = await send(app, big)
    const refusedEarly = r.status === 400
    const refusedLate = list.at(-1)?.type === 'failed' && list.at(-1)?.error.kind === 'too-large'
    expect(refusedEarly || refusedLate).toBe(true)
    // the header lies: the body is counted as it is read
    const lying = await app.req('POST', `${dbPath}/import`, big, { 'content-length': '10' })
    const ev = events(lying.text)
    expect(lying.status === 400 || ev.at(-1)?.type === 'failed').toBe(true)
  })

  it('a script of very many statements, of statements that all fail, and one that never ends are all bounded', async () => {
    const many = await send(app, new TextEncoder().encode('SELECT 1;\n'.repeat(200_000)))
    expect(many.ms).toBeLessThan(8000)
    expect(many.list.at(-1)?.type).toMatch(/done|failed/)
    // every failure is counted, a thousand are sent
    const failing = await send(app, new TextEncoder().encode('SELEC 1;\n'.repeat(5000)), '?onError=continue')
    const last = failing.list.at(-1) as Json
    expect(last.type === 'failed' || last.errors === 5000).toBe(true)
    expect(failing.list.filter((e) => e.type === 'issue').length).toBeLessThanOrEqual(1000)
    const endless = await send(app, new TextEncoder().encode('SELECT pg_sleep(60);\n'))
    expect(endless.list.at(-1)).toMatchObject({ type: 'failed', error: { kind: 'timeout' } })
    expect(endless.ms).toBeLessThan(8000)
    expect(await until(async () => (await active('%pg_sleep(60)%')) === '0', 5000)).toBe(true)
  })

  it('a COPY block without an end, NUL bytes and an open dollar quote end with a report', async () => {
    await setup(['CREATE TABLE IF NOT EXISTS public.ec (i int)'], db)
    for (const [label, body] of [
      ['copy without end', new TextEncoder().encode('COPY public.ec FROM stdin;\n1\n2\n')],
      ['copy of bad rows', new TextEncoder().encode('COPY public.ec FROM stdin;\nx\ty\tz\n\\.\n')],
      ['nul bytes', new Uint8Array(8192)],
      ['open dollar quote', new TextEncoder().encode(`SELECT $$ ${'x'.repeat(500_000)}`)],
      ['open string', new TextEncoder().encode(`SELECT '${"''".repeat(100_000)}`)],
      ['open comment', new TextEncoder().encode(`/* ${'/* '.repeat(50_000)}`)],
      ['only semicolons', new TextEncoder().encode(';'.repeat(500_000))],
      [
        'psql commands',
        new TextEncoder().encode('\\! id\n\\copy public.ec from /etc/passwd\n\\i /etc/passwd\nSELECT 1;\n'),
      ],
      ['empty', new Uint8Array(0)],
    ] as const) {
      const { r, list, ms } = await send(app, body)
      expect([label, r.status < 500, ms < 8000]).toEqual([label, true, true])
      if (r.status === 200)
        expect([label, list.at(-1)?.type]).toEqual([label, expect.stringMatching(/done|failed/)])
      expect(r.text).not.toContain('root:')
    }
    // nothing of the server's files came in through a psql command
    expect((await admin('SELECT count(*)::text FROM public.ec WHERE i IS NULL', undefined, db))[0]?.[0]).toBe(
      '0',
    )
  })

  // DEFECT S-08 (low): bytes that are not UTF-8 are decoded leniently: each becomes U+FFFD and the
  // statement runs. A dump in LATIN1 or WIN1252 (pg_dump of such a database says so with
  // `SET client_encoding`) is loaded with every non-ASCII character replaced, and the import reports
  // success: silent corruption of the data it was asked to store.
  // Fix: decode with `fatal: true` in the script reader of the import (pg-dump load) and report an
  // issue with the line; or honour the file's client_encoding by sending the bytes as they are.
  it('bytes that are not UTF-8 are reported, not stored as U+FFFD', async () => {
    await setup(['CREATE TABLE IF NOT EXISTS public.enc (v text)', 'TRUNCATE public.enc'], db)
    const bytes = Buffer.concat([
      Buffer.from("INSERT INTO public.enc VALUES ('caf"),
      Buffer.from([0xe9]),
      Buffer.from("');\n"),
    ])
    const { list } = await send(app, bytes)
    const stored = await admin('SELECT v FROM public.enc', undefined, db)
    const reported = list.some((e) => e.type === 'issue' || e.type === 'failed')
    expect(reported || stored[0]?.[0] === 'café').toBe(true)
    expect(stored.some(([v]) => (v ?? '').includes('�'))).toBe(false)
  })

  it('every connection of the imports is given back', async () => {
    expect(await until(async () => (await active('%')) === '0', 5000)).toBe(true)
  })
})
