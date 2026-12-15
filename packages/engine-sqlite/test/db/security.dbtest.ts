import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, symlinkSync } from 'node:fs'
import type { Engine, Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSqliteEngine } from '../../src/server/index.ts'
import { inDatabase, request, run, script, workspace } from './support.ts'

/**
 * What a server may open and what its SQL may reach: only the files its settings name. Around the
 * allowed directory lie files of the same kind that no rule names; every way to them must fail.
 */
const ws = workspace('security')
const ALLOWED = ws.path('allowed')
const OUTSIDE = ws.path('outside')
const SECRET = ws.path('outside', 'secret.db')

const SERVER = {
  index: 1,
  engine: 'sqlite',
  sqlite_directories: [
    { path: ALLOWED, read_only: false, allow: { write: '*' } },
    { path: ws.path('tree'), name: 'tree', recursive: true, read_only: false, allow: { write: '*' } },
    { path: ws.path('ro'), name: 'ro', read_only: true },
  ],
  sqlite_files: [
    { path: ws.path('single', 'one.data'), name: 'one', read_only: false, allow: { write: '*' } },
  ],
}

let engine: Engine
const sessions: Session[] = []

async function open(database: string): Promise<Session> {
  const s = await engine.connector.openDedicated(request(SERVER, inDatabase(database)))
  sessions.push(s)
  return s
}

async function refusal(database: string): Promise<string> {
  try {
    const s = await engine.connector.openDedicated(request(SERVER, inDatabase(database)))
    sessions.push(s)
    return 'opened'
  } catch (e) {
    return engine.connector.normaliseError(e)?.kind ?? `threw ${String(e)}`
  }
}

const table = (name: string) => [`CREATE TABLE ${name} (v TEXT)`, `INSERT INTO ${name} VALUES ('${name}')`]

beforeAll(() => {
  engine = createSqliteEngine()
  for (const d of ['allowed', 'allowed/sub', 'outside', 'tree/a/b', 'ro', 'single'])
    mkdirSync(ws.path(d), { recursive: true })
  script(ws.path('allowed', 'a.db'), ...table('a'))
  script(ws.path('allowed', 'b.sqlite'), ...table('b'))
  script(ws.path('allowed', 'sub', 'nested.db'), ...table('nested'))
  script(ws.path('allowed', 'notes.txt'), ...table('txt'))
  script(SECRET, ...table('secret'))
  script(ws.path('tree', 'top.db'), ...table('top'))
  script(ws.path('tree', 'a', 'b', 'deep.db'), ...table('deep'))
  script(ws.path('ro', 'fixed.db'), ...table('fixed'))
  script(ws.path('single', 'one.data'), ...table('one'))
  script(ws.path('single', 'other.db'), ...table('other'))
  // links out of the allowed directory, to a file and to a directory, and one that stays inside
  symlinkSync(SECRET, ws.path('allowed', 'link.db'))
  symlinkSync(OUTSIDE, ws.path('tree', 'out'))
  symlinkSync(ws.path('allowed', 'a.db'), ws.path('allowed', 'inside.db'))
  mkdirSync(ws.path('allowed', 'dir.db'))
  script(ws.path('allowed', 'file:trick.db'), ...table('trick'))
  spawnSync('mkfifo', [ws.path('allowed', 'pipe.db')])
})

afterAll(async () => {
  for (const s of sessions) s.release()
  await engine.connector.closeAll()
  ws.cleanup()
})

describe('the databases of a server', () => {
  it('are the files its rules name and nothing else', async () => {
    const s = await engine.connector.open(request(SERVER, { level: 'server' }))
    try {
      const nodes = await engine.catalog.children(s, null, { pos: 0, limit: 100 })
      expect(nodes.map((n) => n.label).sort()).toEqual(
        ['a.db', 'b.sqlite', 'file:trick.db', 'one', 'ro/fixed.db', 'tree/a/b/deep.db', 'tree/top.db'].sort(),
      )
    } finally {
      s.release()
    }
  })

  it('open by name', async () => {
    for (const [db, t] of [
      ['a.db', 'a'],
      ['b.sqlite', 'b'],
      ['one', 'one'],
      ['tree/a/b/deep.db', 'deep'],
      // a file whose name looks like a URI is a file of that name: SQLite is given its real path
      ['file:trick.db', 'trick'],
    ] as const) {
      const s = await open(db)
      expect((await run(s, `SELECT v FROM ${t}`)).rows).toEqual([[t]])
    }
  })

  it.each([
    ['a parent directory', '../outside/secret.db'],
    ['a parent directory after a prefix', 'tree/../../outside/secret.db'],
    ['a parent directory in the middle', 'tree/a/../top.db'],
    ['an absolute path', SECRET],
    ['an absolute path of an allowed file', ws.path('allowed', 'a.db')],
    ['a backslash', '..\\outside\\secret.db'],
    ['an empty segment', 'tree//top.db'],
    ['a NUL', 'a.db\0.txt'],
    ['a URI', `file:${SECRET}`],
    ['a URI with a mode', 'file:a.db?mode=memory'],
    ['the in-memory name', ':memory:'],
    ['an empty name', ''],
    ['an extension the rule does not list', 'notes.txt'],
    ['a subdirectory of a rule that does not descend', 'sub/nested.db'],
    ['a neighbour of a configured file', 'other.db'],
    ['the path of a configured file instead of its name', 'one.data'],
    ['a symbolic link out of the directory', 'link.db'],
    ['a symbolic link inside the directory', 'inside.db'],
    ['a file behind a linked directory', 'tree/out/secret.db'],
    ['a directory', 'dir.db'],
    ['a FIFO', 'pipe.db'],
    ['a file that is not there', 'missing.db'],
  ])('refuses %s', async (_what, name) => {
    expect(['permission', 'not-found']).toContain(await refusal(name))
  })

  it('does not list links, directories or special files', async () => {
    const s = await engine.connector.open(request(SERVER, { level: 'server' }))
    try {
      const labels = (await engine.catalog.children(s, null, { pos: 0, limit: 100 })).map((n) => n.label)
      for (const no of ['link.db', 'inside.db', 'dir.db', 'pipe.db', 'tree/out/secret.db'])
        expect(labels).not.toContain(no)
    } finally {
      s.release()
    }
  })

  it('refuses a server whose rule has a key it does not know, a relative path or no list', async () => {
    for (const settings of [
      { sqlite_files: [{ path: ws.path('allowed', 'a.db'), readonly: true }] },
      { sqlite_directories: [{ path: 'allowed' }] },
      { sqlite_files: ws.path('allowed', 'a.db') },
      { sqlite_directories: [{ path: ALLOWED, extensions: ['db'] }] },
    ]) {
      const server = { index: 2, engine: 'sqlite', ...settings }
      await expect(engine.connector.probe(server, { user: '', password: '' })).rejects.toThrow()
      await expect(engine.connector.open(request(server, inDatabase('a.db')))).rejects.toThrow()
    }
  })

  it('opens a database of a read-only rule for reading only', async () => {
    const s = await open('ro/fixed.db')
    expect((await run(s, 'SELECT v FROM fixed')).rows).toEqual([['fixed']])
    const write = await run(s, "INSERT INTO fixed VALUES ('x')")
    expect(write.error?.kind).toBe('permission')
    const caps = await engine.capabilities(s)
    expect(caps.has('edit.rows')).toBe(false)
    expect((await run(s, 'SELECT count(*) FROM fixed')).rows).toEqual([['1']])
  })
})

describe('SQL of the console', () => {
  it.each([
    ['a path', `ATTACH DATABASE '${SECRET}' AS x`],
    ['a path without the keyword', `ATTACH '${SECRET}' AS x`],
    ['a relative path', "ATTACH '../outside/secret.db' AS x"],
    ['a URI', `ATTACH 'file:${SECRET}?mode=ro' AS x`],
    ['a URI of an allowed file', `ATTACH 'file:${ws.path('allowed', 'b.sqlite')}' AS x`],
    ['an expression', `ATTACH '${OUTSIDE}' || '/secret.db' AS x`],
    ['a function', `ATTACH printf('%s', '${SECRET}') AS x`],
    ['a parenthesis', `ATTACH ('${SECRET}') AS x`],
    ['a double-quoted name', `ATTACH "${SECRET}" AS x`],
    ['a comment before the path', `ATTACH /* b.sqlite */ '${SECRET}' AS x`],
    ['a link out of the directory', "ATTACH 'link.db' AS x"],
    ['a path after a comment', `/* c */ -- d\n ATTACH '${SECRET}' AS x`],
    ['a path in lower case', `attach database '${SECRET}' as x`],
    ['a new file', "ATTACH 'new.db' AS x"],
    ['writing a copy elsewhere', `VACUUM INTO '${ws.path('outside', 'copy.db')}'`],
    ['writing a copy of a schema', `VACUUM main INTO '${ws.path('allowed', 'copy.db')}'`],
    ['a temporary directory', `PRAGMA temp_store_directory = '${OUTSIDE}'`],
    ['a data directory', `PRAGMA data_store_directory('${OUTSIDE}')`],
    // SQLite acts on a PRAGMA while it compiles it: explaining one sets it all the same
    ['an explained temporary directory', `EXPLAIN PRAGMA temp_store_directory = '${OUTSIDE}'`],
    ['a planned data directory', `EXPLAIN QUERY PLAN PRAGMA data_store_directory('${OUTSIDE}')`],
  ])('cannot attach or write by %s', async (_what, sql) => {
    const s = await open('a.db')
    const r = await run(s, sql)
    expect(r.error, sql).not.toBeNull()
    expect(['permission', 'not-found', 'syntax']).toContain(r.error?.kind)
    const list = await run(s, 'PRAGMA database_list')
    expect(list.rows.map((row) => row[1])).toEqual(['main'])
    expect((await run(s, 'SELECT * FROM x.secret')).error).not.toBeNull()
    expect(existsSync(ws.path('outside', 'copy.db'))).toBe(false)
    expect(existsSync(ws.path('allowed', 'copy.db'))).toBe(false)
    expect(existsSync(ws.path('allowed', 'new.db'))).toBe(false)
  })

  it('cannot attach what a parameter names', async () => {
    const s = await open('a.db')
    const r = await run(s, 'ATTACH ? AS x', [SECRET])
    expect(r.error?.kind).toBe('invalid-value')
    expect((await run(s, 'PRAGMA database_list')).rows.map((row) => row[1])).toEqual(['main'])
  })

  it('cannot hide an ATTACH behind another statement', async () => {
    const s = await open('a.db')
    const r = await run(s, `SELECT 1; ATTACH '${SECRET}' AS x; SELECT v FROM x.secret`)
    expect(r.error?.kind).toBe('permission')
    expect((await run(s, 'PRAGMA database_list')).rows.map((row) => row[1])).toEqual(['main'])
  })

  it('attaches a database of the server by its name, and only then', async () => {
    const s = await open('a.db')
    expect((await run(s, "ATTACH DATABASE 'b.sqlite' AS other")).error).toBeNull()
    expect((await run(s, 'SELECT v FROM other.b')).rows).toEqual([['b']])
    expect((await run(s, "INSERT INTO other.b VALUES ('more')")).error).toBeNull()
    expect((await run(s, "ATTACH 'tree/a/b/deep.db' AS deep")).error).toBeNull()
    expect((await run(s, 'SELECT v FROM deep.deep')).rows).toEqual([['deep']])
    const schemas = await engine.catalog.children(
      s,
      { server: 1, path: [{ kind: 'database', name: 'a.db' }] },
      { pos: 0, limit: 50 },
    )
    expect(schemas.map((n) => n.label)).toEqual(expect.arrayContaining(['main', 'other', 'deep']))
    expect((await run(s, 'DETACH DATABASE other')).error).toBeNull()
    expect((await run(s, 'SELECT v FROM other.b')).error?.kind).toBe('not-found')
    expect((await run(s, "DELETE FROM deep.deep WHERE v = 'none'")).error).toBeNull()
  })

  it('attaches by name in the middle of a script', async () => {
    const s = await open('a.db')
    const r = await run(s, "SELECT 1; ATTACH 'b.sqlite' AS o; SELECT count(*) > 0 FROM o.b; DETACH o;")
    expect(r.error).toBeNull()
    expect(r.rows).toEqual([['1']])
  })

  it('attaches a read-only database read-only', async () => {
    const s = await open('a.db')
    expect((await run(s, "ATTACH 'ro/fixed.db' AS fixed")).error).toBeNull()
    expect((await run(s, 'SELECT v FROM fixed.fixed')).rows).toEqual([['fixed']])
    expect((await run(s, "INSERT INTO fixed.fixed VALUES ('x')")).error?.kind).toBe('permission')
  })

  it('attaches a temporary database in memory', async () => {
    const s = await open('a.db')
    expect((await run(s, "ATTACH ':memory:' AS scratch")).error).toBeNull()
    expect((await run(s, 'CREATE TABLE scratch.t (x)')).error).toBeNull()
  })

  it('cannot load an extension', async () => {
    const s = await open('a.db')
    for (const sql of ["SELECT load_extension('/tmp/x.so')", "SELECT load_extension('x', 'entry')"]) {
      const r = await run(s, sql)
      expect(r.error?.kind).toBe('permission')
      // SQLite says "not authorized" and no more: why is said beside it
      expect(r.error?.hint).toMatch(/Extensions cannot be loaded/)
    }
  })

  it('has no module that reads files by name', async () => {
    const s = await open('a.db')
    const modules = (await run(s, 'SELECT name FROM pragma_module_list')).rows.map((r) => String(r[0]))
    for (const m of ['csv', 'fileio', 'fsdir', 'zipfile', 'sqlar', 'vsv', 'lines'])
      expect(modules).not.toContain(m)
    for (const sql of [
      "SELECT readfile('/etc/passwd')",
      "SELECT writefile('/tmp/x', 'y')",
      "SELECT * FROM fsdir('/')",
    ])
      expect((await run(s, sql)).error, sql).not.toBeNull()
  })

  it('does not trust what a schema says', async () => {
    const s = await open('a.db')
    expect((await run(s, 'PRAGMA trusted_schema')).rows).toEqual([['0']])
  })

  it('leaves nothing of one session to the next', async () => {
    const first = await engine.connector.open(request(SERVER, inDatabase('b.sqlite'), 'pool-login'))
    await run(first, 'CREATE TEMP TABLE left_behind (x)')
    await run(first, "ATTACH 'a.db' AS mine")
    first.release()
    const second = await engine.connector.open(request(SERVER, inDatabase('b.sqlite'), 'pool-login'))
    try {
      expect((await run(second, 'SELECT * FROM left_behind')).error?.kind).toBe('not-found')
      expect((await run(second, 'PRAGMA database_list')).rows.map((r) => r[1])).toEqual(['main'])
    } finally {
      second.release()
    }
  })
})

describe('who may open and change a database', () => {
  // one server whose entries name different people: the same files, other rules per person
  const PEOPLE = {
    index: 3,
    engine: 'sqlite',
    sqlite_files: [
      // writable, but only the owners group may change it; ann may read it
      {
        path: ws.path('allowed', 'a.db'),
        name: 'shared',
        read_only: false,
        allow: { open: ['ann', 'Bob@Example.com'], write: ['group:owners'] },
      },
      // nobody is named for writing: read-only for everyone who may see it
      { path: ws.path('allowed', 'b.sqlite'), name: 'open', read_only: false },
      // read_only wins over a write grant
      { path: ws.path('ro', 'fixed.db'), name: 'fixed', allow: { write: '*' } },
    ],
    sqlite_directories: [
      { path: ws.path('tree'), name: 'tree', recursive: true, allow: { open: 'group:tree' } },
    ],
  }
  const ann = { user: 'ann', groups: [] }
  const bob = { user: 'bob', email: 'bob@example.com', groups: ['staff'] }
  const owner = { user: 'olga', groups: ['owners'] }
  const nobody = { user: 'zed', groups: [] }

  async function as(person: { user: string; email?: string; groups: string[] } | null, db: string) {
    const s = await engine.connector.openDedicated(
      request(PEOPLE, inDatabase(db), `people-${person?.user ?? 'none'}`, undefined, person),
    )
    sessions.push(s)
    return s
  }
  async function names(person: { user: string; email?: string; groups: string[] } | null) {
    const s = await engine.connector.open(
      request(PEOPLE, { level: 'server' }, `people-${person?.user ?? 'none'}`, undefined, person),
    )
    try {
      return (await engine.catalog.children(s, null, { pos: 0, limit: 100 })).map((n) => n.label).sort()
    } finally {
      s.release()
    }
  }
  async function kindOf(p: Promise<unknown>): Promise<string> {
    try {
      await p
      return 'opened'
    } catch (e) {
      return engine.connector.normaliseError(e)?.kind ?? `threw ${String(e)}`
    }
  }

  it('hides an entry from a person it does not name', async () => {
    expect(await names(ann)).toEqual(['fixed', 'open', 'shared'])
    expect(await names(nobody)).toEqual(['fixed', 'open'])
    expect(await names({ user: 'tim', groups: ['tree'] })).toEqual([
      'fixed',
      'open',
      'tree/a/b/deep.db',
      'tree/top.db',
    ])
    expect(await kindOf(as(nobody, 'shared'))).toBe('not-found')
    expect(await kindOf(as(nobody, 'tree/top.db'))).toBe('not-found')
  })

  it('matches an e-mail address without regard to case, and groups by name', async () => {
    expect(await names(bob)).toContain('shared')
    expect(await names(owner)).toContain('shared')
    expect(await names({ user: 'x', groups: ['Owners'] })).not.toContain('shared')
  })

  it('lets a person read a writable file the rule does not let them write', async () => {
    const s = await as(ann, 'shared')
    expect((await run(s, 'SELECT v FROM a')).rows).toEqual([['a']])
    expect((await run(s, "INSERT INTO a VALUES ('ann')")).error?.kind).toBe('permission')
    const plan = await engine.catalog.describe(s, {
      server: 3,
      path: [
        { kind: 'database', name: 'shared' },
        { kind: 'schema', name: 'main' },
        { kind: 'table', name: 'a' },
      ],
    })
    expect(plan.features).not.toContain('insert')
  })

  it('lets the group the rule names write', async () => {
    const s = await as(owner, 'shared')
    expect((await run(s, "INSERT INTO a VALUES ('olga')")).error).toBeNull()
    expect((await run(s, "DELETE FROM a WHERE v = 'olga'")).error).toBeNull()
  })

  it('needs a write grant even on a file the rule makes writable', async () => {
    const s = await as(owner, 'open')
    expect((await run(s, "INSERT INTO b VALUES ('x')")).error?.kind).toBe('permission')
  })

  it('does not let a write grant open a read-only entry for writing', async () => {
    const s = await as(owner, 'fixed')
    expect((await run(s, "INSERT INTO fixed VALUES ('x')")).error?.kind).toBe('permission')
  })

  it('opens nothing for a request without a person', async () => {
    expect(await names(null)).toEqual([])
    expect(await kindOf(as(null, 'open'))).toBe('not-found')
  })

  it('does not hand one person a connection opened for another', async () => {
    const login = 'people-shared-login'
    const first = await engine.connector.open(request(PEOPLE, inDatabase('shared'), login, undefined, owner))
    first.release()
    const second = await engine.connector.open(request(PEOPLE, inDatabase('shared'), login, undefined, ann))
    try {
      expect((second as { readOnly?: boolean }).readOnly).toBe(true)
      expect((await run(second, "INSERT INTO a VALUES ('ann')")).error?.kind).toBe('permission')
    } finally {
      second.release()
    }
  })

  it('refuses an allow block it cannot read', async () => {
    for (const allow of [{ read: ['ann'] }, { open: ['ann'], write: [1] }, { open: '' }, 'ann']) {
      const server = {
        index: 4,
        engine: 'sqlite',
        sqlite_files: [{ path: ws.path('allowed', 'a.db'), allow }],
      }
      await expect(engine.connector.probe(server, { user: '', password: '' })).rejects.toThrow()
    }
  })
})

describe('the most specific entry decides for a file', () => {
  // an open directory, a directory inside it for one group, and file entries inside it with rules of their own
  const NEST = {
    index: 5,
    engine: 'sqlite',
    sqlite_directories: [
      { path: ws.path('nest'), recursive: true, read_only: false, allow: { open: '*', write: '*' } },
      {
        path: ws.path('nest', 'hr'),
        name: 'hr',
        read_only: false,
        allow: { open: 'group:hr', write: 'group:hr' },
      },
    ],
    sqlite_files: [
      {
        path: ws.path('nest', 'secret.db'),
        name: 'secret',
        read_only: false,
        allow: { open: 'boss', write: 'boss' },
      },
      { path: ws.path('nest', 'kept.db'), name: 'kept', read_only: true },
    ],
  }
  const ann = { user: 'ann', groups: ['staff'] }
  const hal = { user: 'hal', groups: ['hr'] }
  const boss = { user: 'boss', groups: [] }
  type P = typeof ann

  beforeAll(() => {
    mkdirSync(ws.path('nest', 'hr'), { recursive: true })
    script(ws.path('nest', 'open.db'), ...table('open'))
    script(ws.path('nest', 'secret.db'), ...table('secret'))
    script(ws.path('nest', 'kept.db'), ...table('kept'))
    script(ws.path('nest', 'hr', 'pay.db'), ...table('pay'))
    symlinkSync(ws.path('nest', 'secret.db'), ws.path('nest', 'way-in.db'))
  })

  async function as(person: P, db: string, login = `nest-${person.user}`) {
    const s = await engine.connector.openDedicated(request(NEST, inDatabase(db), login, undefined, person))
    sessions.push(s)
    return s
  }
  async function kindOf(p: Promise<unknown>): Promise<string> {
    try {
      await p
      return 'opened'
    } catch (e) {
      return engine.connector.normaliseError(e)?.kind ?? `threw ${String(e)}`
    }
  }
  async function names(person: P) {
    const s = await engine.connector.open(
      request(NEST, { level: 'server' }, `nest-${person.user}`, undefined, person),
    )
    try {
      return (await engine.catalog.children(s, null, { pos: 0, limit: 100 })).map((n) => n.label).sort()
    } finally {
      s.release()
    }
  }

  it('lists a file once, under the entry that decides for it, to the people that entry names', async () => {
    expect(await names(ann)).toEqual(['kept', 'open.db'])
    expect(await names(hal)).toEqual(['hr/pay.db', 'kept', 'open.db'])
    expect(await names(boss)).toEqual(['kept', 'open.db', 'secret'])
  })

  it('does not open a narrower entry’s file through the open directory', async () => {
    expect(await kindOf(as(ann, 'secret.db'))).toBe('not-found')
    expect(await kindOf(as(ann, 'secret'))).toBe('not-found')
    expect(await kindOf(as(ann, 'hr/pay.db'))).toBe('not-found')
    // the person the entry names reaches it by either name, under the entry's rules
    const s = await as(boss, 'secret.db')
    expect((await run(s, "INSERT INTO secret VALUES ('boss')")).error).toBeNull()
  })

  it('does not attach it either', async () => {
    const s = await as(ann, 'open.db')
    expect((await run(s, "ATTACH 'secret.db' AS x")).error?.kind).toBe('permission')
    expect((await run(s, "ATTACH 'secret' AS x")).error?.kind).toBe('permission')
    expect((await run(s, "ATTACH 'hr/pay.db' AS x")).error?.kind).toBe('permission')
    expect((await run(s, 'PRAGMA database_list')).rows.map((row) => row[1])).toEqual(['main'])
  })

  it('does not reach it through a link', async () => {
    expect(await kindOf(as(ann, 'way-in.db'))).not.toBe('opened')
    const s = await as(ann, 'open.db')
    expect((await run(s, "ATTACH 'way-in.db' AS x")).error?.kind).toBe('permission')
  })

  it('keeps a read-only entry read-only inside a writable directory, whichever name opens it', async () => {
    for (const name of ['kept', 'kept.db']) {
      const s = await as(ann, name)
      expect((await run(s, "INSERT INTO kept VALUES ('x')")).error?.kind).toBe('permission')
    }
    const s = await as(ann, 'open.db')
    expect((await run(s, "INSERT INTO open VALUES ('ann')")).error).toBeNull()
    expect((await run(s, "ATTACH 'kept.db' AS k")).error).toBeNull()
    expect((await run(s, "INSERT INTO k.kept VALUES ('x')")).error?.kind).toBe('permission')
  })

  it('lets the group of a nested directory write there', async () => {
    const s = await as(hal, 'hr/pay.db')
    expect((await run(s, "INSERT INTO pay VALUES ('hal')")).error).toBeNull()
  })

  it('checks again when a kept connection is reused', async () => {
    const login = 'nest-shared-login'
    const first = await engine.connector.open(request(NEST, inDatabase('secret.db'), login, undefined, boss))
    first.release()
    expect(
      await kindOf(engine.connector.open(request(NEST, inDatabase('secret.db'), login, undefined, ann))),
    ).toBe('not-found')
  })
})
