import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { type Json, type PgApp, admin, pgApp, pgConfig, q, unique } from './support.ts'

/**
 * What makes the kinds few databases have reachable: the tree's one node per kind that has any,
 * the list each opens, and the script of the server's roles and tablespaces.
 */
let db: string
let t: PgApp
const ROLE = unique('role')
const parent = (...path: [string, string][]) =>
  q({ parent: [{ kind: 'database', name: db }, ...path.map(([kind, name]) => ({ kind, name }))] })
const groups = (nodes: Json[]) =>
  nodes.filter((n) => n.kind === 'object-group').map((n) => [n.ref.path.at(-1).name, n.badges[0].text])

beforeAll(async () => {
  db = await createDatabase('gapsweb')
  for (const st of [
    'CREATE EXTENSION postgres_fdw',
    'CREATE SERVER far FOREIGN DATA WRAPPER postgres_fdw',
    'CREATE SERVER farther FOREIGN DATA WRAPPER postgres_fdw',
    'CREATE SCHEMA app',
    'CREATE SCHEMA bare',
    'CREATE TABLE app.t (a integer PRIMARY KEY, b integer)',
    'CREATE FOREIGN TABLE app.remote (a integer) SERVER far',
    "CREATE COLLATION app.german (provider = icu, locale = 'de-DE')",
    'CREATE STATISTICS app.t_ab ON a, b FROM app.t',
    'CREATE PUBLICATION gw_pub FOR TABLE app.t',
    `CREATE ROLE ${ROLE} LOGIN PASSWORD 'pw' CONNECTION LIMIT 2`,
    `ALTER ROLE ${ROLE} IN DATABASE ${db} SET work_mem = '4MB'`,
  ])
    await admin(st, undefined, db)
  t = pgApp()
  expect((await t.loginAs('super')).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await dropCreatedDatabases()
  await admin(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {})
})

describe('one tree node per kind that has objects', () => {
  it('follows the schemas of a database, with how many there are', async () => {
    const r = await t.get(`/api/servers/1/tree${parent()}`)
    expect(r.status).toBe(200)
    const nodes = r.json.nodes as Json[]
    // the schemas first, the kinds after them
    const firstGroup = nodes.findIndex((n) => n.kind === 'object-group')
    expect(nodes.slice(0, firstGroup).every((n) => n.kind === 'schema')).toBe(true)
    expect(groups(nodes)).toEqual([
      ['foreign-data-wrapper', '1'],
      ['foreign-server', '2'],
      ['publication', '1'],
    ])
    const fdw = nodes.find((n) => n.ref.path.at(-1).name === 'foreign-server')
    expect(fdw).toMatchObject({
      label: 'Foreign servers',
      hasChildren: false,
      features: ['list:foreign-server'],
    })
    // every node of the level counts the same total
    expect(new Set(nodes.map((n) => n.page.total))).toEqual(new Set([nodes.length]))
  })

  it('pages the schemas and puts the kinds on the page that ends them', async () => {
    const all = (await t.get(`/api/servers/1/tree${parent()}`)).json.nodes as Json[]
    const schemas = all.filter((n) => n.kind === 'schema').length
    const first = (
      await t.get(`/api/servers/1/tree${q({ parent: [{ kind: 'database', name: db }], limit: 1 })}`)
    ).json.nodes as Json[]
    expect(first).toHaveLength(1)
    expect(first[0]?.kind).toBe('schema')
    expect(first[0]?.page.total).toBe(all.length)
    const rest = (
      await t.get(`/api/servers/1/tree${q({ parent: [{ kind: 'database', name: db }], limit: 50, pos: 1 })}`)
    ).json.nodes as Json[]
    expect(rest.filter((n) => n.kind === 'schema')).toHaveLength(schemas - 1)
    expect(groups(rest)).toHaveLength(3)
  })

  it('shows them below a schema that has any, and nothing new below one that has none', async () => {
    const app = (await t.get(`/api/servers/1/tree${parent(['schema', 'app'])}`)).json.nodes as Json[]
    expect(groups(app)).toEqual([
      ['collation', '1'],
      ['statistics', '1'],
    ])
    // the foreign table is an object of its own, as before
    expect(app.some((n) => n.kind === 'foreign-table' && n.label === 'remote')).toBe(true)
    expect(app.at(-1)?.kind).toBe('object-group')
    const bare = (await t.get(`/api/servers/1/tree${parent(['schema', 'bare'])}`)).json.nodes as Json[]
    expect(bare).toEqual([])
  })

  it('is one more heading of a grouped schema, which opens onto the kinds', async () => {
    const app = (await t.get(`/api/servers/1/tree${parent(['schema', 'app'])}&grouped=1`)).json
      .nodes as Json[]
    expect(app.every((n) => n.kind === 'group')).toBe(true)
    expect(app.at(-1)).toMatchObject({
      label: 'More objects',
      hasChildren: true,
      group: { kinds: ['object-group'], count: 2 },
    })
    const below = (await t.get(`/api/servers/1/tree${parent(['schema', 'app'])}&kinds=object-group`)).json
      .nodes as Json[]
    expect(groups(below)).toEqual([
      ['collation', '1'],
      ['statistics', '1'],
    ])
    expect(below[0]?.page.total).toBe(2)
    const bare = (await t.get(`/api/servers/1/tree${parent(['schema', 'bare'])}&grouped=1`)).json
      .nodes as Json[]
    expect(bare.map((n) => n.label)).not.toContain('More objects')
  })

  it('leaves them out when the list is asked for by kind or by name', async () => {
    const byKind = (await t.get(`/api/servers/1/tree${parent(['schema', 'app'])}&kinds=table`)).json
      .nodes as Json[]
    expect(byKind.map((n) => n.kind)).toEqual(['table'])
    const byName = (await t.get(`/api/servers/1/tree${parent()}&search=app`)).json.nodes as Json[]
    expect(byName.map((n) => n.kind)).toEqual(['schema'])
    const found = (await t.get(`/api/servers/1/databases/${db}/search?text=app`)).json
    expect(JSON.stringify(found)).not.toContain('object-group')
  })

  it('the list a node opens holds the objects, each with a definition', async () => {
    const list = await t.post(`/api/servers/1/databases/${db}/objects/list`, {
      parent: [{ kind: 'database', name: db }],
      kind: 'foreign-server',
    })
    expect(list.status).toBe(200)
    expect((list.json.objects as Json[]).map((o) => o.label)).toEqual(['far', 'farther'])
    const inSchema = await t.post(`/api/servers/1/databases/${db}/objects/list`, {
      parent: [
        { kind: 'database', name: db },
        { kind: 'schema', name: 'app' },
      ],
      kind: 'collation',
    })
    expect((inSchema.json.objects as Json[]).map((o) => o.label)).toEqual(['german'])
  })

  it('counts only what the signed-in role can use, unless the server shows everything', async () => {
    const plain = pgApp()
    try {
      expect((await plain.loginAs('plain')).status).toBe(200)
      const got = await plain.get(`/api/servers/1/tree${parent()}`)
      expect(got.json.nodes, JSON.stringify(got.json)).toBeDefined()
      const nodes = got.json.nodes as Json[]
      // no USAGE on the wrapper or its servers: the publication is all that is left
      expect(groups(nodes)).toEqual([['publication', '1']])
    } finally {
      await plain.close()
    }
    const open = pgApp(pgConfig({ show_inaccessible: true }))
    try {
      expect((await open.loginAs('plain')).status).toBe(200)
      const nodes = (await open.get(`/api/servers/1/tree${parent()}`)).json.nodes as Json[]
      expect(groups(nodes)).toEqual([
        ['foreign-data-wrapper', '1'],
        ['foreign-server', '2'],
        ['publication', '1'],
      ])
    } finally {
      await open.close()
    }
  })
})

describe('roles and tablespaces as a script over HTTP', () => {
  it('says the connection can, and describes the switches', async () => {
    expect((await t.get('/api/servers/1')).json.caps).toContain('export.globals')
    const r = await t.get('/api/servers/1/transfer/globals/options')
    expect(r.status).toBe(200)
    expect((r.json.options as Json[]).map((o) => o.name)).toEqual([
      'roles',
      'tablespaces',
      'passwords',
      'databaseSettings',
      'privileges',
      'comments',
    ])
  })

  it('writes the roles with their settings in one database, and leaves out what is switched off', async () => {
    const r = await t.post('/api/servers/1/transfer/globals', {})
    expect(r.status).toBe(200)
    expect(r.json.warnings).toEqual([])
    expect(r.json.filename).toMatch(/-roles-and-tablespaces\.sql$/)
    const script = r.json.script as string
    expect(script).toContain(`CREATE ROLE ${ROLE};`)
    expect(script).toMatch(
      new RegExp(`ALTER ROLE ${ROLE} WITH .* CONNECTION LIMIT 2 PASSWORD 'SCRAM-SHA-256`),
    )
    expect(script).toContain(`ALTER ROLE ${ROLE} IN DATABASE ${db} SET work_mem TO '4MB';`)
    const bare = await t.post('/api/servers/1/transfer/globals', {
      options: { passwords: 'false', databaseSettings: 'false' },
    })
    expect(bare.json.script).not.toContain('PASSWORD')
    expect(bare.json.script).not.toContain('IN DATABASE')
    expect(bare.json.script).toContain(`CREATE ROLE ${ROLE};`)
  })

  it('refuses an option it did not offer', async () => {
    const r = await t.post('/api/servers/1/transfer/globals', { options: { nonsense: 'true' } })
    expect(r.status).toBeGreaterThanOrEqual(400)
  })

  it('gives a role that is no superuser the script without password hashes, and says so', async () => {
    const plain = pgApp()
    try {
      expect((await plain.loginAs('plain')).status).toBe(200)
      const r = await plain.post('/api/servers/1/transfer/globals', {})
      expect(r.status).toBe(200)
      expect(r.json.warnings).toEqual(['Passwords are left out: only a superuser can read them.'])
      expect(r.json.script).not.toContain('PASSWORD')
      expect(r.json.script).toContain(`CREATE ROLE ${ROLE};`)
    } finally {
      await plain.close()
    }
  })

  it('leaves the session usable', async () => {
    await t.post('/api/servers/1/transfer/globals', {})
    const r = await t.get(`/api/servers/1/tree${parent()}`)
    expect(r.status).toBe(200)
  })
})
