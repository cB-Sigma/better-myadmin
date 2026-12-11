import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { quoteIdent } from '../../../../tests/pg/support/client.ts'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { hasControl, setup } from './security-support.ts'
import { type Json, type PgApp, admin, pgApp, q, unique } from './support.ts'

/**
 * Security review (docs/architecture/21-neutral-api-security-review.md), area 3: names and values
 * that are SQL to a careless builder, through every route that writes a statement.
 *
 * Every hostile name carries a statement that would create `sec_pwned_<n>` (a table or a role) if
 * it were ever read as SQL. The suite ends by looking for those, and for the canary table.
 */
const LANG = 'sql:postgresql'
const TAG = unique('pw').replace(/^bmah_/, '')
const PWNED = `sec_pwned_${TAG}`
const PAYLOAD = `CREATE TABLE public.${PWNED}_t (i int); CREATE ROLE ${PWNED}_r`

/** Names chosen by hand: each is a way out of one kind of quoting. */
const HAND: string[] = [
  `x"; ${PAYLOAD}; --`,
  `x'; ${PAYLOAD}; --`,
  `x\\"; ${PAYLOAD}; --`,
  `x\\'; ${PAYLOAD}; --`,
  `x$$; ${PAYLOAD}; --`,
  `x$a$; ${PAYLOAD}; $a$`,
  `x*/; ${PAYLOAD}; /*`,
  `x\n; ${PAYLOAD};\n--`,
  `x\r\n\t; ${PAYLOAD}`,
  'select',
  'table',
  'user',
  'Mixed Case',
  'UPPER',
  'with.dot',
  'with"."dots',
  'with/slash',
  'with%25percent',
  'with?query=1&x=2#frag',
  'with space ',
  ' leading',
  '..',
  'ünïcödé',
  'ｓｅｌｅｃｔ',
  'аdmin',
  '‮evil',
  'zero​width',
  '😀',
  `e'\\x27`,
  '%s %d %1$s',
  '${PAYLOAD} {0} :name @name ?',
  '$1',
  '--',
  '/*',
  ';',
  '"',
  "'",
  '\\',
  '""',
  'a'.repeat(63),
  'é'.repeat(31),
]

/** A small deterministic generator (mulberry32): the same names on every run. */
function generated(count: number, seed = 0x5ec0de): string[] {
  let s = seed
  const next = () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const parts = [
    '"',
    "'",
    '\\',
    ';',
    '--',
    '/*',
    '*/',
    '$$',
    '$x$',
    '\n',
    '\t',
    ' ',
    '.',
    ',',
    '(',
    ')',
    '%',
    '_',
    '::',
    'DROP',
    'select',
    ` ${PAYLOAD} `,
    'é',
    'ß',
    '​',
    '😀',
    'a',
    'Z',
    '0',
    '=',
    '<',
    '>',
    '&',
    '|',
    '{',
    '}',
    '[',
    ']',
    '`',
    '~',
    '!',
    '@',
    '#',
    '?',
    '+',
    '/',
  ]
  const out = new Set<string>()
  while (out.size < count) {
    const n = 1 + Math.floor(next() * 7)
    let name = ''
    for (let i = 0; i < n; i++) name += parts[Math.floor(next() * parts.length)]
    // PostgreSQL keeps 63 bytes of a name: two names must not meet there
    if (Buffer.byteLength(name) > 0 && Buffer.byteLength(name) <= 63 && name.trim() !== '') out.add(name)
  }
  return [...out]
}

const ALL_NAMES = [...new Set([...HAND, ...generated(40)])].filter((n) => Buffer.byteLength(n) <= 63)
/** `.` and `..` are created too, but have no address in a path (S-11, below). */
const NAMES = ALL_NAMES.filter((n) => n !== '.' && n !== '..')

let db: string
let dbPath: string
let t: PgApp

const seg = (name: string) => encodeURIComponent(name)
const dbRef = () => [{ kind: 'database', name: db }]
const tableRef = (schema: string, table: string) => [
  ...dbRef(),
  { kind: 'schema', name: schema },
  { kind: 'table', name: table },
]
const tablePath = (schema: string, table: string) => `${dbPath}/schemas/${seg(schema)}/tables/${seg(table)}`
const sql = (text: string, values?: (string | null)[], database: string = db) => admin(text, values, database)
const errorOf = (r: { json: Json }) => r.json.error as Json | undefined

/** What is wrong with the answers collected in a loop: the test shows every case at once. */
const problems: string[] = []
const check = (ok: boolean, what: string) => {
  if (!ok) problems.push(what)
}
const flush = () => {
  const found = problems.splice(0)
  expect(found).toEqual([])
}

async function nothingEscaped() {
  const tables = await sql('SELECT relname FROM pg_class WHERE relname LIKE $1', [`${PWNED}%`])
  const roles = await sql('SELECT rolname FROM pg_roles WHERE rolname LIKE $1', [`${PWNED}%`])
  const canary = await sql('SELECT count(*)::text, min(v) FROM public.canary')
  expect({ tables, roles, canary }).toEqual({ tables: [], roles: [], canary: [['1', 'alive']] })
}

beforeAll(async () => {
  db = await createDatabase('sec_inject')
  dbPath = `/api/servers/1/databases/${db}`
  const statements = [
    'CREATE TABLE public.canary (id int PRIMARY KEY, v text)',
    "INSERT INTO public.canary VALUES (1, 'alive')",
    'CREATE TABLE public.plain_t (id int PRIMARY KEY, v text, n numeric, j jsonb)',
    `INSERT INTO public.plain_t VALUES (1, 'one', 1.5, '{"a": 1}'), (2, 'two', 2.5, '[]'), (3, NULL, NULL, NULL)`,
  ]
  for (const name of ALL_NAMES) {
    const i = quoteIdent(name)
    statements.push(
      `CREATE SCHEMA ${i}`,
      `CREATE TABLE ${i}.${i} (id int PRIMARY KEY, ${i} text)`,
      `INSERT INTO ${i}.${i} VALUES (1, 'first'), (2, 'second')`,
    )
  }
  await setup(statements, db)
  t = pgApp()
  expect((await t.loginAs('super')).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await setup([`DROP TABLE IF EXISTS public.${PWNED}_t`, `DROP ROLE IF EXISTS ${PWNED}_r`], db).catch(
    () => {},
  )
  await dropCreatedDatabases()
})

describe(`${NAMES.length} hostile names of schemas, tables and columns`, () => {
  it('are listed by the tree and found by the search as they are', async () => {
    const schemas = await t.get(`/api/servers/1/tree${q({ parent: dbRef(), limit: 1000 })}`)
    expect(schemas.status).toBe(200)
    const labels = new Set((schemas.json.nodes as Json[]).map((n) => n.label as string))
    for (const name of ALL_NAMES) {
      check(labels.has(name), `schema not listed: ${JSON.stringify(name)}`)
      const parent = [...dbRef(), { kind: 'schema', name }]
      const below = await t.get(`/api/servers/1/tree${q({ parent, kinds: 'table' })}`)
      check(
        below.status === 200 && (below.json.nodes as Json[]).map((n) => n.label).join('\u0001') === name,
        `tree of ${JSON.stringify(name)}: ${below.status} ${JSON.stringify(below.json).slice(0, 200)}`,
      )
      const found = await t.get(`/api/servers/1/tree${q({ parent, search: name })}`)
      check(found.status === 200, `tree search ${JSON.stringify(name)}: ${found.status}`)
      const search = await t.get(`/api/servers/1/search${q({ scope: dbRef(), text: name.slice(0, 256) })}`)
      check(
        search.status === 200,
        `search ${JSON.stringify(name)}: ${search.status} ${JSON.stringify(search.json).slice(0, 200)}`,
      )
    }
    flush()
    await nothingEscaped()
  })

  it('are described, browsed, filtered, sorted, projected and counted', async () => {
    for (const name of NAMES) {
      const path = tablePath(name, name)
      const at = JSON.stringify(name)
      const described = await t.get(path)
      check(
        described.status === 200 &&
          JSON.stringify(described.json).includes(JSON.stringify(name).slice(1, -1)),
        `describe ${at}: ${described.status} ${JSON.stringify(described.json).slice(0, 200)}`,
      )
      const page = await t.post(`${path}/browse`, {
        filter: {
          and: [
            { field: [name], op: 'eq', value: 'second' },
            { not: { field: [name], op: 'in', values: ['first', name] } },
          ],
        },
        sort: [
          { field: [name], dir: 'desc' },
          { field: ['id'], dir: 'asc' },
        ],
        projection: [[name], ['id']],
        count: 'exact',
      })
      check(
        page.status === 200 && (page.json.records as Json[] | undefined)?.length === 1,
        `browse ${at}: ${page.status} ${JSON.stringify(page.json).slice(0, 300)}`,
      )
      const count = await t.post(`${path}/count`, {
        filter: { field: [name], op: 'isNotNull' },
        mode: 'exact',
      })
      check(
        count.status === 200 && JSON.stringify(count.json).includes('2'),
        `count ${at}: ${count.status} ${JSON.stringify(count.json).slice(0, 200)}`,
      )
      const form = await t.get(`${path}/insert-form`)
      check(form.status === 200, `insert-form ${at}: ${form.status}`)
    }
    flush()
    await nothingEscaped()
  })

  it('take an insert, an update by identity and a delete, and nothing else changes', async () => {
    for (const name of NAMES) {
      const path = tablePath(name, name)
      const at = JSON.stringify(name)
      const insert = await t.post(`${path}/changes`, {
        changes: [
          {
            op: 'insert',
            values: [
              { field: ['id'], value: '3' },
              { field: [name], value: name },
            ],
          },
        ],
        returning: true,
      })
      check(
        insert.status === 200 && insert.json.ok === true,
        `insert ${at}: ${insert.status} ${JSON.stringify(insert.json).slice(0, 300)}`,
      )
      const page = await t.post(`${path}/browse`, { filter: { field: ['id'], op: 'eq', value: '3' } })
      const id = page.json.records?.[0]?.id as string | undefined
      check(typeof id === 'string', `identity ${at}: ${JSON.stringify(page.json).slice(0, 200)}`)
      if (typeof id !== 'string') continue
      const preview = await t.post(`${path}/changes/preview`, {
        changes: [{ op: 'update', id, set: [{ field: [name], value: `${name}'--` }] }],
      })
      check(preview.status === 200, `preview ${at}: ${preview.status}`)
      const update = await t.post(`${path}/changes`, {
        changes: [{ op: 'update', id, set: [{ field: [name], value: `${name}'--` }] }],
      })
      check(
        update.status === 200 && update.json.ok === true && update.json.results?.[0]?.affected === 1,
        `update ${at}: ${update.status} ${JSON.stringify(update.json).slice(0, 300)}`,
      )
      const stored = await sql(
        `SELECT ${quoteIdent(name)} FROM ${quoteIdent(name)}.${quoteIdent(name)} ORDER BY id`,
      )
      check(
        JSON.stringify(stored) === JSON.stringify([['first'], ['second'], [`${name}'--`]]),
        `stored ${at}: ${JSON.stringify(stored)}`,
      )
      const fresh = (await t.post(`${path}/browse`, { filter: { field: ['id'], op: 'eq', value: '3' } })).json
        .records?.[0]?.id as string
      const del = await t.post(`${path}/changes`, { changes: [{ op: 'delete', id: fresh }] })
      check(
        del.status === 200 && del.json.ok === true && del.json.results?.[0]?.affected === 1,
        `delete ${at}: ${del.status} ${JSON.stringify(del.json).slice(0, 300)}`,
      )
      const left = await sql(`SELECT count(*)::text FROM ${quoteIdent(name)}.${quoteIdent(name)}`)
      check(left[0]?.[0] === '2', `left ${at}: ${JSON.stringify(left)}`)
    }
    flush()
    await nothingEscaped()
  })

  it('have a definition that creates the same table again, and are read by the object routes', async () => {
    for (const name of NAMES) {
      const at = JSON.stringify(name)
      const ref = tableRef(name, name)
      const def = await t.get(`${tablePath(name, name)}/definition`)
      check(def.status === 200, `definition ${at}: ${def.status} ${JSON.stringify(def.json).slice(0, 200)}`)
      if (def.status === 200) {
        // the script is run again in a database of its own shape: drop, then what the definition says
        const text = def.json.query.text as string
        const again = await t.post(`${dbPath}/execute`, {
          query: {
            language: LANG,
            text: `BEGIN; DROP TABLE ${quoteIdent(name)}.${quoteIdent(name)}; ${text}\n; ROLLBACK`,
          },
          tab: 'defs',
        })
        const failed = (again.json.statements as Json[] | undefined)?.find((s) => s.error !== null)
        check(
          again.status === 200 && failed === undefined,
          `definition of ${at} does not run: ${JSON.stringify(failed?.error?.message)} in ${text.slice(0, 160)}`,
        )
        if (failed !== undefined) {
          await t.post(`${dbPath}/execute`, { query: { language: LANG, text: 'ROLLBACK' }, tab: 'defs' })
        }
      }
      for (const route of ['properties', 'definition', 'dependencies']) {
        const r = await t.post(`${dbPath}/objects/${route}`, { ref })
        check(r.status < 500, `objects/${route} ${at}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`)
      }
      const viaRef = await t.get(`/api/servers/1/definition${q({ ref })}`)
      check(viaRef.status < 500, `definition?ref ${at}: ${viaRef.status}`)
      const listed = await t.post(`${dbPath}/objects/list`, {
        parent: [...dbRef(), { kind: 'schema', name }],
        kind: 'table',
      })
      check(listed.status < 500, `objects/list ${at}: ${listed.status}`)
    }
    await t.post('/api/servers/1/execute/close', { tab: 'defs' })
    flush()
    await nothingEscaped()
  })

  it('are maintained, explained, granted on, exported and imported', async () => {
    for (const name of NAMES) {
      const at = JSON.stringify(name)
      const ref = tableRef(name, name)
      const preview = await t.post(`${dbPath}/maintenance/preview`, { ref, operation: 'analyze' })
      check(preview.status === 200, `maintenance preview ${at}: ${preview.status}`)
      const ran = await t.post(`${dbPath}/maintenance/run`, { ref, operation: 'analyze' })
      check(
        ran.status === 200 && ran.json.ok === true,
        `maintenance run ${at}: ${ran.status} ${JSON.stringify(ran.json).slice(0, 300)}`,
      )
      const privileges = await t.post(`${dbPath}/privileges`, {
        target: { kind: 'table', schema: name, name },
      })
      check(
        privileges.status < 500,
        `privileges ${at}: ${privileges.status} ${JSON.stringify(privileges.json).slice(0, 200)}`,
      )
      const ticket = await t.post(`${dbPath}/export`, {
        kind: 'bulk',
        source: { container: ref, fields: [name, 'id'] },
        format: 'csv',
      })
      check(
        ticket.status === 200,
        `export ${at}: ${ticket.status} ${JSON.stringify(ticket.json).slice(0, 200)}`,
      )
      if (ticket.status !== 200) continue
      // the name of the file is the client's to store: no path, no control character, no quote
      const filename = ticket.json.filename as string
      check(
        !hasControl(filename) && !/[/\\"]/.test(filename),
        `filename of ${at}: ${JSON.stringify(filename)}`,
      )
      const file = await t.get(`/api/servers/1/transfer/download/${ticket.json.id}`)
      const disposition = file.res.headers.get('content-disposition') ?? ''
      check(
        file.status === 200 && file.text.includes('first') && file.text.includes('second'),
        `download ${at}: ${file.status} ${file.text.slice(0, 100)}`,
      )
      check(!hasControl(disposition), `Content-Disposition of ${at}: ${JSON.stringify(disposition)}`)
      const dump = await t.post(`${dbPath}/export`, { kind: 'dump', objects: [ref] })
      check(
        dump.status === 200,
        `dump ticket ${at}: ${dump.status} ${JSON.stringify(dump.json).slice(0, 200)}`,
      )
      if (dump.status === 200) {
        const script = await t.get(`/api/servers/1/transfer/download/${dump.json.id}`)
        check(script.status === 200 && script.text.includes('first'), `dump ${at}: ${script.status}`)
      }
      const load = await t.req(
        'POST',
        `${tablePath(name, name)}/import${q({ format: 'csv', fields: JSON.stringify(['id', name]) })}`,
        new TextEncoder().encode(`id,v\n10,"imported ${name.replaceAll('"', '""')}"\n`),
      )
      check(load.status < 500, `import ${at}: ${load.status} ${JSON.stringify(load.json).slice(0, 200)}`)
    }
    flush()
    await nothingEscaped()
  })
})

describe('a name that is a path segment to a URL parser', () => {
  // DEFECT S-11 (low): a schema or a table named `..` (or `.`) has no address. `%2E%2E` in the path
  // is resolved as a dot segment before the routes are matched, so
  // `/databases/d/schemas/%2E%2E/tables/%2E%2E/definition` is answered as `/databases/d/definition`:
  // another resource than the one named (here the script of the whole database). Nothing is reached
  // that the login could not ask for directly, but the address of a request is not what its path
  // says, which is what path rules of a proxy in front rely on.
  // Fix: refuse a request whose raw path has an encoded dot segment (400) in routes/server.ts, and
  // address such names through the `ref` form (`GET /definition?ref=`), which is not a path.
  it.fails('a schema and a table named ".." are described under their own address', async () => {
    const r = await t.get(tablePath('..', '..'))
    expect(r.status).toBe(200)
  })

  it('the tree still lists them, and the reference form reads them', async () => {
    const parent = [...dbRef(), { kind: 'schema', name: '..' }]
    const below = await t.get(`/api/servers/1/tree${q({ parent, kinds: 'table' })}`)
    expect((below.json.nodes as Json[]).map((n) => n.label)).toEqual(['..'])
    const def = await t.get(`/api/servers/1/definition${q({ ref: tableRef('..', '..') })}`)
    expect(def.status).toBe(200)
    expect(def.json.query.text).toContain('CREATE TABLE "..".".."')
  })
})

describe('hostile names of roles', () => {
  it('are created, read, granted to and dropped as they are', async () => {
    const made: string[] = []
    try {
      for (const [i, name] of NAMES.entries()) {
        if (i % 3 !== 0) continue
        // a role name is the server's: keep each run's own
        const role = `${name.slice(0, 40)}${TAG}`
        // the server keeps 63 bytes of a name: a longer one would be another role
        if (Buffer.byteLength(role) > 63) continue
        const at = JSON.stringify(role)
        const create = { kind: 'create-role', role: { name: role, login: false, comment: role } }
        const preview = await t.post('/api/servers/1/accounts/changes/preview', { change: create })
        check(
          preview.status < 500,
          `preview ${at}: ${preview.status} ${JSON.stringify(preview.json).slice(0, 200)}`,
        )
        const applied = await t.post('/api/servers/1/accounts/changes', { change: create })
        if (/[\r\n]/.test(role)) {
          // the server itself takes no line break in a role name: its refusal, not a broken statement
          check(
            applied.status === 400 && errorOf(applied)?.sqlstate === '22023',
            `create ${at}: ${applied.status}`,
          )
          continue
        }
        check(
          applied.status === 200,
          `create ${at}: ${applied.status} ${JSON.stringify(applied.json).slice(0, 200)}`,
        )
        if (applied.status !== 200) continue
        made.push(role)
        const exists = await sql('SELECT count(*)::text FROM pg_roles WHERE rolname = $1', [role])
        check(exists[0]?.[0] === '1', `role ${at} is not there under its name`)
        const one = await t.get(`/api/servers/1/accounts/one${q({ name: role })}`)
        check(one.status === 200 && one.json.account?.name === role, `read ${at}: ${one.status}`)
        const grants = await t.get(`${dbPath}/accounts/grants${q({ account: role })}`)
        check(
          grants.status < 500,
          `grants ${at}: ${grants.status} ${JSON.stringify(grants.json).slice(0, 200)}`,
        )
        const grant = await t.post('/api/servers/1/accounts/changes', {
          change: {
            kind: 'privilege',
            action: 'grant',
            target: { kind: 'database', name: db },
            privileges: ['CONNECT'],
            grantees: [role],
          },
        })
        check(
          grant.status === 200,
          `grant ${at}: ${grant.status} ${JSON.stringify(grant.json).slice(0, 200)}`,
        )
        const stored = await t.post('/api/servers/1/settings', {
          name: 'work_mem',
          value: '5MB',
          scope: { level: 'stored', database: db, account: role },
        })
        check(
          stored.status < 500,
          `stored setting ${at}: ${stored.status} ${JSON.stringify(stored.json).slice(0, 200)}`,
        )
      }
      flush()
      await nothingEscaped()
    } finally {
      await setup(
        made.flatMap((role) => [`DROP OWNED BY ${quoteIdent(role)}`, `DROP ROLE ${quoteIdent(role)}`]),
        db,
      ).catch(() => {})
    }
  })
})

describe('values and request members that are SQL to a careless builder', () => {
  const browse = (body: Json) => t.post(`${dbPath}/schemas/public/tables/plain_t/browse`, body)
  const evil = [
    `' OR 1=1 --`,
    `'; ${PAYLOAD}; --`,
    `\\'; ${PAYLOAD}; --`,
    `$$; ${PAYLOAD}; $$`,
    `1); ${PAYLOAD}; --`,
    `one' UNION SELECT 1, usename, 1, NULL FROM pg_user --`,
    `%' OR '1' LIKE '1`,
    '\u0000',
    `one\u0000' OR 1=1`,
  ]

  it('a filter value is a value: it matches nothing it does not equal', async () => {
    for (const value of evil) {
      for (const op of ['eq', 'ne', 'like', 'ilike', 'contains', 'startsWith', 'regex']) {
        const r = await browse({ filter: { field: ['v'], op, value } })
        check(r.status < 500, `${op} ${JSON.stringify(value)}: ${r.status}`)
        if (r.status === 200 && op !== 'ne') {
          check(
            (r.json.records as Json[]).length === 0,
            `${op} ${JSON.stringify(value)} matched ${JSON.stringify(r.json.records).slice(0, 200)}`,
          )
        }
      }
      const list = await browse({ filter: { field: ['v'], op: 'in', values: [value, value] } })
      check(
        list.status < 500 && (list.status !== 200 || list.json.records.length === 0),
        `in ${JSON.stringify(value)}`,
      )
      // a number, a json document and an identity that are none
      for (const [field, op] of [
        ['n', 'eq'],
        ['n', 'gt'],
        ['id', 'eq'],
        ['j', 'jsonContains'],
        ['j', 'hasKey'],
      ] as const) {
        const r = await browse({ filter: { field: [field], op, value } })
        check(r.status < 500, `${field} ${op} ${JSON.stringify(value)}: ${r.status}`)
        if (r.status === 200) {
          check(
            (r.json.records as Json[]).length === 0,
            `${field} ${op} ${JSON.stringify(value)} matched rows`,
          )
        }
      }
    }
    flush()
    await nothingEscaped()
  })

  it('a field, an operator, a direction and a projection that are not names are refused', async () => {
    const fields = [
      `id" = 1 OR 1=1 --`,
      `id; ${PAYLOAD}`,
      `v") OR ("v" IS NULL`,
      'public.plain_t.v',
      'v::text',
      'lower(v)',
      '*',
      '1',
      'ctid',
      'xmin',
      'tableoid',
    ]
    for (const field of fields) {
      const system = ['ctid', 'xmin', 'tableoid'].includes(field)
      for (const body of [
        { filter: { field: [field], op: 'isNull' } },
        { sort: [{ field: [field], dir: 'asc' }] },
        { projection: [[field]] },
        { filter: { field: ['v', field], op: 'isNull' } },
      ]) {
        const r = await browse(body)
        // a system column is no field of the description either; it may be refused or read, never a 5xx
        check(
          system ? r.status < 500 : r.status === 400,
          `${JSON.stringify(body)}: ${r.status} ${JSON.stringify(r.json).slice(0, 160)}`,
        )
      }
    }
    for (const op of [
      '=',
      '= 1 OR 1=1 --',
      'eq; DROP TABLE public.canary',
      'EQ',
      '__proto__',
      'constructor',
      'toString',
    ]) {
      const r = await browse({ filter: { field: ['v'], op, value: 'one' } })
      check(r.status === 400, `op ${JSON.stringify(op)}: ${r.status}`)
    }
    for (const dir of ['ASC; DROP TABLE public.canary', 'asc nulls first', '', null, 1]) {
      const r = await browse({ sort: [{ field: ['v'], dir }] })
      check(r.status === 400, `dir ${JSON.stringify(dir)}: ${r.status}`)
    }
    flush()
    await nothingEscaped()
  })

  // DEFECT S-13 (low): the contract says an operator is one the field's type declares in the type
  // catalogue (packages/engine-api/src/filter.ts), and types/describe lists them, but the browse
  // route also takes operators the type does not declare (LIKE on numeric, `contains` on integer,
  // `gt` on jsonb): the server builds predicates no control of the grid can produce, on casts it
  // chooses itself. The values stay parameters, so this is not an injection; it is surface that is
  // neither specified nor tested. Fix: compile only operators of `typeInfo(field).operators`, 400
  // otherwise (packages/engine-postgresql/src/server/data, where the filter is compiled).
  it.fails('an operator the type of the field does not declare is refused', async () => {
    const answers: [string, string, number][] = []
    for (const [field, op, value] of [
      ['n', 'like', '1%'],
      ['id', 'contains', '1'],
      ['j', 'gt', '1'],
    ] as const) {
      const r = await browse({ filter: { field: [field], op, value } })
      answers.push([field, op, r.status])
    }
    expect(answers.filter(([, , status]) => status !== 400)).toEqual([])
  })

  it('an operator of another kind of value altogether is refused', async () => {
    for (const [field, op, value] of [
      ['v', 'jsonContains', '{}'],
      ['v', 'isTrue', undefined],
      ['n', 'hasKey', 'a'],
      ['id', 'arrayContains', '{1}'],
    ] as const) {
      const r = await browse({ filter: { field: [field], op, ...(value !== undefined ? { value } : {}) } })
      check(r.status === 400, `${field} ${op}: ${r.status} ${JSON.stringify(r.json).slice(0, 160)}`)
    }
    flush()
  })

  // DEFECT S-03 (medium): a list of a filter has no bound of its own. More than 65535 values are
  // more parameters than a Bind message can count: the driver writes the count modulo 65536, the
  // server answers a protocol violation (08P01) and the API reports 502 "connection" for what is a
  // malformed request. The same request costs the server the parsing of a 70000-placeholder
  // statement each time. Fix: bound `values` in filterIssues (packages/engine-api/src/filter.ts,
  // e.g. 10 000 per list) and refuse, in the engine, any statement with more than 65535 parameters
  // before it is sent (400 VALIDATION).
  it.fails(
    'a list longer than a statement has parameters is refused as a request, not as a broken connection',
    async () => {
      const values = Array.from({ length: 70_000 }, (_, i) => String(i))
      const r = await browse({ filter: { field: ['id'], op: 'in', values }, count: 'none' })
      expect(r.status).toBe(400)
    },
  )

  it('a filter nested deeper or wider than the limits is refused before it is compiled', async () => {
    const deep = JSON.parse(`${'{"not":'.repeat(40)}{"field":["id"],"op":"isNull"}${'}'.repeat(40)}`)
    expect((await browse({ filter: deep })).status).toBe(400)
    const wide = { or: Array.from({ length: 1001 }, () => ({ field: ['id'], op: 'isNull' })) }
    expect((await browse({ filter: wide })).status).toBe(400)
    const many = {
      and: Array.from({ length: 999 }, (_, i) => ({ field: ['id'], op: 'ne', value: String(i + 10) })),
    }
    const ok = await browse({ filter: many })
    expect(ok.status).toBe(200)
    expect(ok.json.records.length).toBe(3)
    // sort and projection have their bounds too
    expect(
      (await browse({ sort: Array.from({ length: 65 }, () => ({ field: ['id'], dir: 'asc' })) })).status,
    ).toBe(400)
    expect((await browse({ projection: Array.from({ length: 2001 }, () => ['id']) })).status).toBe(400)
    expect((await browse({ page: { offset: 0, limit: 10_001 } })).status).toBe(400)
    expect((await browse({ page: { offset: -1, limit: 1 } })).status).toBe(400)
    expect((await browse({ page: { offset: 1.5, limit: 1 } })).status).toBe(400)
  })

  it('the function of a change is one of the list, and a field of a change is a column', async () => {
    const path = `${dbPath}/schemas/public/tables/plain_t/changes`
    for (const fn of [
      `now()); ${PAYLOAD}; --`,
      'pg_read_file',
      "pg_read_file('/etc/passwd')",
      'lower); DROP TABLE public.canary; --',
      'public.canary',
      '(SELECT rolpassword FROM pg_authid LIMIT 1)',
      'current_setting',
      '__proto__',
    ]) {
      for (const send of [path, `${path}/preview`]) {
        const r = await t.post(send, {
          changes: [
            {
              op: 'insert',
              values: [
                { field: ['id'], value: '50' },
                { field: ['v'], value: '/etc/passwd', fn },
              ],
            },
          ],
        })
        const refused = r.status === 400 || (r.status === 200 && r.json.ok === false)
        check(
          refused,
          `fn ${JSON.stringify(fn)} on ${send.slice(-8)}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`,
        )
      }
    }
    for (const field of [`v" = 'x', "id`, `v = (SELECT 'x'); --`, 'ctid', 'nope']) {
      const r = await t.post(path, {
        changes: [
          {
            op: 'insert',
            values: [
              { field: ['id'], value: '51' },
              { field: [field], value: 'x' },
            ],
          },
        ],
      })
      const refused = r.status === 400 || (r.status === 200 && r.json.ok === false)
      check(refused, `field ${JSON.stringify(field)}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`)
    }
    expect(await sql('SELECT count(*)::text FROM public.plain_t')).toEqual([['3']])
    flush()
    await nothingEscaped()
  })

  it('a raw filter is one predicate: it cannot end the statement or start another', async () => {
    for (const text of [
      `true; ${PAYLOAD}`,
      `true); ${PAYLOAD}; --`,
      'true) UNION ALL SELECT 1, rolname, 1, NULL FROM pg_roles --',
      'true ORDER BY 1 LIMIT 1 OFFSET 0 --',
      'true -- ',
      'true /*',
      `$$ ; ${PAYLOAD}`,
      "'",
      ')',
      '',
    ]) {
      const r = await browse({ filter: { raw: { language: LANG, text } }, count: 'none' })
      check(r.status < 500, `raw ${JSON.stringify(text)}: ${r.status}`)
      if (r.status === 200) {
        // whatever it accepted, the page is rows of this table and nothing of another
        check(
          !JSON.stringify(r.json.records).includes('postgres') && (r.json.records as Json[]).length <= 3,
          `raw ${JSON.stringify(text)} answered ${JSON.stringify(r.json.records).slice(0, 200)}`,
        )
      }
    }
    // the language of the raw fragment is the engine's own
    const other = await browse({ filter: { raw: { language: 'sql:mysql', text: 'true' } } })
    check(other.status === 400, `raw of another language: ${other.status}`)
    flush()
    await nothingEscaped()
  })

  it('a type name, a reference and a search text are data', async () => {
    for (const type of [
      `integer); ${PAYLOAD}; --`,
      `text'; ${PAYLOAD}; --`,
      'integer[][][][][][][]',
      'public."canary"',
      'pg_catalog.int4; SELECT 1',
      `"${'x'.repeat(200)}"`,
      '',
      '%',
    ]) {
      const r = await t.get(`${dbPath}/types/describe${q({ type })}`)
      check(r.status < 500, `types/describe ${JSON.stringify(type)}: ${r.status}`)
    }
    for (const ref of [
      [
        { kind: 'database', name: db },
        { kind: `schema"; ${PAYLOAD}`, name: 'public' },
      ],
      [{ kind: 'database', name: `${db}"; ${PAYLOAD}; --` }],
      [
        { kind: 'database', name: db },
        { kind: 'schema', name: 'public' },
        { kind: 'table', name: `canary"; ${PAYLOAD}; --` },
      ],
      [
        { kind: 'database', name: db },
        { kind: 'schema', name: 'public' },
        { kind: 'function', name: `x(integer); ${PAYLOAD}` },
      ],
      [{ kind: 'table', name: 'canary' }],
      [{ kind: '__proto__', name: 'x' }],
      [],
    ]) {
      for (const path of [
        `/api/servers/1/tree${q({ parent: ref })}`,
        `/api/servers/1/search${q({ scope: ref, text: 'x' })}`,
        `/api/servers/1/definition${q({ ref })}`,
      ]) {
        const r = await t.get(path)
        check(r.status < 500, `${path.slice(15, 60)} ${JSON.stringify(ref).slice(0, 80)}: ${r.status}`)
      }
      for (const route of ['properties', 'definition', 'dependencies']) {
        const r = await t.post(`${dbPath}/objects/${route}`, { ref })
        check(r.status < 500, `objects/${route} ${JSON.stringify(ref).slice(0, 80)}: ${r.status}`)
      }
      const m = await t.post(`${dbPath}/maintenance/run`, { ref, operation: 'analyze' })
      // an empty reference is the database itself: ANALYZE of all of it, by design
      check(
        m.status < 500 && (ref.length === 0 || m.json.ok !== true),
        `maintenance ${JSON.stringify(ref).slice(0, 80)}: ${m.status}`,
      )
    }
    for (const text of [`%'; ${PAYLOAD}; --`, '%', '_', '\\', `\\'`, 'a'.repeat(256)]) {
      const r = await t.get(`/api/servers/1/search${q({ scope: dbRef(), text })}`)
      check(r.status === 200, `search ${JSON.stringify(text)}: ${r.status}`)
    }
    // a database of the path that is a connection string to a careless connector
    for (const name of [`${db} user=postgres`, `${db}?sslmode=disable`, `postgres://x@/${db}`, `"${db}"`]) {
      const r = await t.get(`/api/servers/1/databases/${seg(name)}/completion`)
      check(r.status >= 400 && r.status < 500, `database ${JSON.stringify(name)}: ${r.status}`)
    }
    flush()
    await nothingEscaped()
  })

  // DEFECT S-12 (low): a NUL in the database of the path reaches the startup packet, the server
  // answers a protocol violation and the API reports 502 "connection": a gateway error for a
  // malformed request, and a failed connection attempt on the server for each such request.
  // Fix: refuse a database, schema or object name with U+0000 in namespaceOf / containerOf
  // (apps/server/src/engines/http.ts) with 400 before a connection is opened.
  it.fails('a database name with a NUL is refused as a request', async () => {
    const r = await t.get(`/api/servers/1/databases/${seg(`${db}\u0000`)}/completion`)
    expect(r.status).toBe(400)
  })

  it('the options of maintenance, explain, export and import are values of their lists', async () => {
    const ref = tableRef('public', 'plain_t')
    for (const [operation, options] of [
      [`analyze; ${PAYLOAD}`, undefined],
      ['vacuum', { verbose: `true); ${PAYLOAD}; --` }],
      ['vacuum', { [`verbose); ${PAYLOAD}; --`]: 'true' }],
      ['vacuum', { parallel: `2); ${PAYLOAD}; --` }],
      ['reindex', { tablespace: `pg_default; ${PAYLOAD}` }],
      ['cluster', { index: `plain_t_pkey; ${PAYLOAD}` }],
    ] as const) {
      for (const route of ['preview', 'run']) {
        const r = await t.post(`${dbPath}/maintenance/${route}`, {
          ref,
          operation,
          ...(options ? { options } : {}),
        })
        check(
          r.status < 500 && (r.status !== 200 || r.json.ok !== true || route === 'preview'),
          `maintenance/${route} ${operation} ${JSON.stringify(options)}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`,
        )
      }
    }
    for (const options of [
      { format: `json); ${PAYLOAD}; --` },
      { [`costs); ${PAYLOAD}; --`]: 'true' },
      { buffers: `true); ${PAYLOAD}; --` },
    ]) {
      const r = await t.post(`${dbPath}/explain`, { query: { language: LANG, text: 'SELECT 1' }, options })
      check(
        r.status === 400,
        `explain ${JSON.stringify(options)}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`,
      )
    }
    // explain takes one statement: a second one is not run behind it
    const two = await t.post(`${dbPath}/explain`, {
      query: { language: LANG, text: `SELECT 1; ${PAYLOAD}` },
      analyze: true,
    })
    check(two.status < 500, `explain of two statements: ${two.status}`)
    for (const options of [
      { delimiter: `'; ${PAYLOAD}; --` },
      { delimiter: `,' ); ${PAYLOAD}; --` },
      { nullString: `'); ${PAYLOAD}; --` },
      { quote: `'` },
      { escape: `\\'); ${PAYLOAD}; --` },
      { encoding: `UTF8'); ${PAYLOAD}; --` },
      { [`header); ${PAYLOAD}; --`]: 'true' },
      { header: `true); ${PAYLOAD}; --` },
    ]) {
      const ticket = await t.post(`${dbPath}/export`, {
        kind: 'bulk',
        source: { container: ref },
        format: 'csv',
        options,
      })
      check(ticket.status < 500, `export ${JSON.stringify(options)}: ${ticket.status}`)
      if (ticket.status === 200) {
        const file = await t.get(`/api/servers/1/transfer/download/${ticket.json.id}`)
        check(
          file.status < 500,
          `download ${JSON.stringify(options)}: ${file.status} ${file.text.slice(0, 120)}`,
        )
      }
      const load = await t.req(
        'POST',
        `${dbPath}/schemas/public/tables/plain_t/import${q({ format: 'csv', options: JSON.stringify(options) })}`,
        new TextEncoder().encode('id,v,n,j\n'),
      )
      check(load.status < 500, `import ${JSON.stringify(options)}: ${load.status}`)
    }
    // a query to export is one statement
    for (const text of [
      `SELECT 1; ${PAYLOAD}`,
      `SELECT 1) TO STDOUT; ${PAYLOAD}; COPY (SELECT 1`,
      `COPY public.canary TO PROGRAM 'id'`,
      `SELECT pg_read_file('/etc/passwd') INTO public.${PWNED}_t`,
      `CREATE TABLE public.${PWNED}_t (i int)`,
    ]) {
      const ticket = await t.post(`${dbPath}/export`, {
        kind: 'bulk',
        source: { query: { language: LANG, text } },
        format: 'csv',
      })
      check(ticket.status < 500, `export of ${JSON.stringify(text)}: ${ticket.status}`)
      if (ticket.status === 200) await t.get(`/api/servers/1/transfer/download/${ticket.json.id}`)
    }
    expect(await sql('SELECT count(*)::text FROM public.plain_t')).toEqual([['3']])
    flush()
    await nothingEscaped()
  })
})

describe('the export of a query', () => {
  // DEFECT S-02 (medium): the query of a bulk export is put inside COPY (…) TO STDOUT as it is, and
  // PostgreSQL takes INSERT / UPDATE / DELETE … RETURNING and data-modifying CTEs there. The
  // statement runs when the file is fetched, which is a GET: a request the browser sends without
  // the token (a link, an <img>, a prefetch) once a ticket exists, and one that the API, its
  // documentation and every proxy treat as a read. The rows are gone when the download starts,
  // whether or not the file arrives. Fix: run the export in a READ ONLY transaction
  // (BEGIN TRANSACTION READ ONLY … COMMIT around the COPY in the bulk export of
  // packages/engine-postgresql/src/server), and refuse at ticket time a statement whose effect the
  // query language classifies as anything but `read`.
  it.fails('reads: a statement that writes is refused, and the GET of the file changes nothing', async () => {
    await setup(
      [
        'CREATE TABLE IF NOT EXISTS public.export_victim (id int PRIMARY KEY, v text)',
        "INSERT INTO public.export_victim VALUES (1, 'a'), (2, 'b'), (3, 'c') ON CONFLICT DO NOTHING",
      ],
      db,
    )
    for (const text of [
      'DELETE FROM public.export_victim WHERE id = 1 RETURNING *',
      'WITH d AS (DELETE FROM public.export_victim WHERE id = 2 RETURNING *) SELECT * FROM d',
      "UPDATE public.export_victim SET v = 'x' WHERE id = 3 RETURNING *",
    ]) {
      const ticket = await t.post(`${dbPath}/export`, {
        kind: 'bulk',
        source: { query: { language: LANG, text } },
        format: 'csv',
      })
      if (ticket.status === 200) await t.get(`/api/servers/1/transfer/download/${ticket.json.id}`)
    }
    expect(await sql('SELECT id::text, v FROM public.export_victim ORDER BY id')).toEqual([
      ['1', 'a'],
      ['2', 'b'],
      ['3', 'c'],
    ])
  })
})

describe('the paging of a console statement', () => {
  const run = (text: string, more: Json = {}) =>
    t.post(`${dbPath}/execute`, { query: { language: LANG, text }, ...more })

  it('an orderBy column is a name of the result, quoted, never a fragment', async () => {
    for (const column of [
      `id; ${PAYLOAD}`,
      `id" DESC; ${PAYLOAD}; --`,
      '1',
      'id DESC',
      'id, v',
      '(SELECT 1)',
      'random()',
      `v" COLLATE "C`,
    ]) {
      const r = await run('SELECT id, v FROM public.plain_t', { orderBy: [{ column, dir: 'asc' }] })
      check(r.status < 500, `orderBy ${JSON.stringify(column)}: ${r.status}`)
      const s = r.json.statements?.[0] as Json | undefined
      // accepted as a name there is no such column; anything else is a refusal of the request
      check(
        r.status === 400 || (s !== undefined && s.error !== null),
        `orderBy ${JSON.stringify(column)} ran: ${JSON.stringify(s).slice(0, 200)}`,
      )
    }
    flush()
    await nothingEscaped()
  })

  it('pages what was written, whatever follows the statement', async () => {
    const cases: [string, number][] = [
      ['SELECT id FROM public.plain_t -- a comment', 2],
      ['SELECT id FROM public.plain_t /* a comment */', 2],
      ['SELECT id FROM public.plain_t /* nested /* comment */ */ ;', 2],
      ["SELECT id FROM public.plain_t WHERE v IS DISTINCT FROM $q$;--$q$ AND v IS DISTINCT FROM ';--'", 2],
      ['WITH x AS (SELECT id FROM public.plain_t) SELECT id FROM x', 2],
      ['(SELECT id FROM public.plain_t) UNION ALL (SELECT id FROM public.plain_t)', 2],
      ['SELECT id FROM public.plain_t ORDER BY id DESC -- LIMIT 1', 2],
      ['SELECT id FROM public.plain_t LIMIT 3 -- x', 2],
      ['SELECT id FROM public.plain_t LIMIT 1', 1],
      ['SELECT id FROM public.plain_t OFFSET 2', 1],
      ['SELECT id FROM public.plain_t FETCH FIRST 1 ROW ONLY', 1],
      ['TABLE public.plain_t', 2],
      ['VALUES (1), (2), (3)', 2],
      ['SELECT id FROM public.plain_t FOR UPDATE', 2],
      ['SELECT\n  id\nFROM\n  public.plain_t\n\n\n', 2],
      ['SELECT id FROM public.plain_t;;;', 2],
      ['SELECT 1 AS "a;b", 2 AS "--", 3 AS "/*" FROM public.plain_t', 2],
    ]
    for (const [text, rows] of cases) {
      const r = await run(text, { limit: 2 })
      const s = r.json.statements?.[0] as Json | undefined
      check(
        r.status === 200 && s !== undefined && s.error === null && s.rows.length === rows,
        `${JSON.stringify(text)}: ${r.status} ${JSON.stringify(s?.error?.message ?? s?.rows?.length)}`,
      )
    }
    // a statement that writes is run once, with or without paging
    const before = await sql('SELECT count(*)::text FROM public.plain_t')
    const w = await run(
      "WITH i AS (INSERT INTO public.plain_t (id, v) VALUES (900, 'cte') RETURNING id) SELECT id FROM i",
      { limit: 1 },
    )
    check(w.status === 200, `writing CTE: ${w.status}`)
    const after = await sql("SELECT count(*)::text FROM public.plain_t WHERE v = 'cte'")
    check(Number(after[0]?.[0]) <= 1, `a writing CTE ran ${after[0]?.[0]} times`)
    await sql('DELETE FROM public.plain_t WHERE id = 900')
    expect(await sql('SELECT count(*)::text FROM public.plain_t')).toEqual(before)
    flush()
    await nothingEscaped()
  })

  it('splits a script where the server would: nothing hides in a string, a dollar quote or a comment', async () => {
    const r = await run(
      [
        `SELECT 'a;b' AS s`,
        `SELECT $$;${PAYLOAD};$$ AS s`,
        'SELECT $tag$;$not$;$tag$ AS s',
        `SELECT 1 /* ; ${PAYLOAD}; */ AS s`,
        `SELECT 2 -- ; ${PAYLOAD};\n AS s`,
        `SELECT E'\\';${PAYLOAD};--' AS s`,
        `SELECT U&'\\0027;' AS s`,
        `SELECT "s;" FROM (SELECT 1 AS "s;") x`,
      ].join(';\n'),
    )
    expect(r.status).toBe(200)
    const statements = r.json.statements as Json[]
    expect(statements.map((s) => s.error?.message ?? null)).toEqual(new Array(8).fill(null))
    expect(statements.every((s) => s.rows.length === 1)).toBe(true)
    await nothingEscaped()
  })
})
