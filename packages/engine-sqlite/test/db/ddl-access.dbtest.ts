import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { type CapabilityKey, type ObjectRef, ref } from '@bettermyadmin/engine-api'
import type {
  DdlPort,
  NormalizationPort,
  Person,
  ServerConfig,
  Session,
} from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createSqliteEngine } from '../../src/server/index.ts'
import { inDatabase, request, run, script, workspace } from './support.ts'

/**
 * Who may change what: the forms, the copies, find and replace and the normalization wizard under
 * the rules of the server's files as each person has them. A person who may open a database and
 * not change it has none of the capabilities, and the engine refuses whatever is asked anyway. A
 * copy into another file reaches only a file the person may change, by its name in the rules.
 */
const ws = workspace('ddl-access')
const engine = createSqliteEngine()
const ddl = engine.feature('ddl') as DdlPort
const norm = engine.feature('normalization') as NormalizationPort

const ANN: Person = { user: 'ann', groups: [] }
const BOB: Person = { user: 'bob', groups: [] }
const SERVER: ServerConfig = {
  index: 1,
  engine: 'sqlite',
  sqlite_files: [
    // ann may change it, bob may open it
    {
      path: ws.path('mine.db'),
      name: 'mine',
      read_only: false,
      allow: { open: ['ann', 'bob'], write: ['ann'] },
    },
    { path: ws.path('shared.db'), name: 'shared', read_only: false, allow: { open: '*', write: '*' } },
    // ann may open it and not change it
    {
      path: ws.path('locked.db'),
      name: 'locked',
      read_only: false,
      allow: { open: ['ann', 'carol'], write: ['carol'] },
    },
    // ann does not see it
    {
      path: ws.path('hidden.db'),
      name: 'hidden',
      read_only: false,
      allow: { open: ['carol'], write: ['carol'] },
    },
    // read-only for everyone, whatever its allow block says
    { path: ws.path('fixed.db'), name: 'fixed', allow: { open: '*', write: '*' } },
  ],
}
const FILES = ['mine', 'shared', 'locked', 'hidden', 'fixed'] as const
const OUTSIDE = ws.path('outside', 'secret.db')

const at = (db: string, name: string, ...part: [string, string][]): ObjectRef =>
  ref(1, ['database', db], ['schema', 'main'], ['table', name], ...part)
const open = (person: Person, db: string) =>
  engine.connector.open(request(SERVER, inDatabase(db), `access-${person.user}`, undefined, person))
const kindOf = async (f: () => Promise<unknown>): Promise<string | null> => {
  try {
    await f()
    return null
  } catch (e) {
    const error = engine.connector.normaliseError(e)
    if (error === null) throw e
    return error.kind
  }
}
/** What a file holds, read from outside the engine. */
function dump(file: string): unknown {
  const db = new DatabaseSync(ws.path(file), { readOnly: true })
  try {
    const schema = db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY name').all()
    const data = schema
      .filter((r) => r.type === 'table' && !String(r.name).startsWith('sqlite_'))
      .map((r) => db.prepare(`SELECT rowid AS "(rowid)", * FROM "${String(r.name)}" ORDER BY rowid`).all())
    return JSON.parse(JSON.stringify({ schema, data }))
  } finally {
    db.close()
  }
}
const rows = async (s: Session, text: string) => {
  const out = await run(s, text)
  if (out.error !== null) throw new Error(`${text}: ${out.error.message}`)
  return out.rows
}
const attached = async (s: Session) => (await rows(s, 'PRAGMA database_list')).map((r) => r[1])

function load(): void {
  for (const name of FILES) {
    script(
      ws.path(`${name}.db`),
      'DROP TABLE IF EXISTS people',
      'DROP TABLE IF EXISTS copied',
      'DROP TABLE IF EXISTS "we ""ird"',
      'DROP TABLE IF EXISTS phones',
      'DROP TABLE IF EXISTS cities',
      'DROP TABLE IF EXISTS people_copy',
      'CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL, city TEXT, zip TEXT, phone1 TEXT, phone2 TEXT, shout TEXT AS (upper(name)))',
      'CREATE INDEX people_city ON people (city)',
      'CREATE TRIGGER people_named AFTER UPDATE OF name ON people BEGIN SELECT 1; END',
      "INSERT INTO people VALUES (1, 'ann', 'Ulm', '89073', '111', NULL), (2, 'bob', 'Ulm', '89073', '222', '333'), (5, 'cy', 'Bonn', '53111', NULL, NULL)",
    )
  }
  script(OUTSIDE, 'DROP TABLE IF EXISTS secret', 'CREATE TABLE secret (v)', "INSERT INTO secret VALUES ('s')")
}

beforeAll(load)
afterAll(async () => {
  await engine.connector.closeAll()
  ws.cleanup()
})

const WRITING: CapabilityKey[] = [
  'structure.create',
  'structure.alter',
  'structure.rename',
  'structure.duplicate',
  'structure.empty',
  'structure.normalize',
  'ddl.preview',
  'edit.findReplace',
  'edit.findReplaceRegex',
  'edit.rows',
]

describe('a person who may open a database and not change it', () => {
  beforeEach(load)

  it.each([
    ['by the rule of the file', BOB, 'mine'],
    ['by another rule of the same server', ANN, 'locked'],
    ['because the file is read-only for everyone', ANN, 'fixed'],
  ] as const)('has no form and is refused by the engine: %s', async (_why, person, db) => {
    const s = await open(person, db)
    try {
      const caps = await engine.capabilities(s)
      for (const key of WRITING) expect(caps.has(key), key).toBe(false)
      const before = dump(`${db}.db`)
      const people = at(db, 'people')
      // reading is theirs: the form's values, the lists, a preview of what would be replaced
      const properties = await ddl.properties(s, people)
      expect((await ddl.list(s, people, 'index')).map((o) => o.label)).toEqual(['people_city'])
      const find = { container: people, field: ['name'], find: 'a', replaceWith: 'A', regex: false }
      expect(await engine.data.replacePreview?.(s, find)).toHaveLength(1)
      const column = { map: { name: 'a', type: 'TEXT' } }
      const attempts: [string, () => Promise<unknown>][] = [
        [
          'create a table',
          () =>
            ddl.apply(s, {
              ref: at(db, 'made'),
              before: null,
              after: { kind: 'table', values: { name: 'made', columns: { list: [column] } } },
            }),
        ],
        [
          'preview a table',
          () =>
            ddl.script(s, {
              ref: at(db, 'made'),
              before: null,
              after: { kind: 'table', values: { name: 'made', columns: { list: [column] } } },
            }),
        ],
        [
          'alter',
          () =>
            ddl.apply(s, {
              ref: people,
              before: properties,
              after: { kind: 'table', values: { ...properties.values, name: 'renamed' } },
            }),
        ],
        ['drop', () => ddl.apply(s, { ref: people, before: properties, after: null })],
        [
          'create an index',
          () =>
            ddl.apply(s, {
              ref: at(db, 'people', ['index', 'i']),
              before: null,
              after: { kind: 'index', values: { name: 'i', columns: 'name' } },
            }),
        ],
        [
          'add a reference',
          async () =>
            ddl.apply(
              s,
              await (ddl.relationChange as NonNullable<DdlPort['relationChange']>)(s, {
                action: 'add',
                source: people,
                fields: ['id'],
                target: people,
                targetFields: ['id'],
              }),
            ),
        ],
        ['empty', () => ddl.empty?.(s, people) as Promise<unknown>],
        ['preview emptying', () => ddl.emptyScript?.(s, people) as Promise<unknown>],
        [
          'copy',
          () =>
            ddl.copy?.(s, {
              source: people,
              target: at(db, 'copied'),
              content: 'structure_and_data',
            }) as Promise<unknown>,
        ],
        [
          'copy into a file they may change',
          () =>
            ddl.copy?.(s, {
              source: people,
              target: at('shared', 'copied'),
              content: 'structure_and_data',
            }) as Promise<unknown>,
        ],
        [
          'preview a copy',
          () =>
            ddl.copyScript?.(s, {
              source: people,
              target: at(db, 'copied'),
              content: 'structure',
            }) as Promise<unknown>,
        ],
        ['replace', () => engine.data.replaceText?.(s, find) as Promise<unknown>],
        [
          'normalize',
          () =>
            norm.apply(s, {
              kind: 'split',
              container: people,
              key: ['city'],
              dependents: ['zip'],
              target: 'cities',
            }),
        ],
        [
          'preview a normalization',
          () =>
            norm.script(s, {
              kind: 'split',
              container: people,
              key: ['city'],
              dependents: ['zip'],
              target: 'cities',
            }),
        ],
      ]
      for (const [what, attempt] of attempts) expect(await kindOf(attempt), what).toBe('permission')
      expect(dump(`${db}.db`)).toEqual(before)
      expect(dump('shared.db')).toEqual(dump('hidden.db'))
      expect(await attached(s)).toEqual(['main'])
    } finally {
      s.release()
    }
  })
})

describe('a copy of a table', () => {
  beforeEach(load)

  it('makes the table again in its file, with its indexes under names of their own and its rowids', async () => {
    const s = await open(ANN, 'mine')
    try {
      const source = at('mine', 'people')
      expect((await ddl.copyOptions?.(s, source))?.map((o) => [o.name, o.default])).toEqual([
        ['dropTarget', 'false'],
        ['foreignKeys', 'true'],
        ['indexes', 'true'],
        ['triggers', 'false'],
      ])
      const copy = { source, target: at('mine', 'we "ird'), content: 'structure_and_data' as const }
      const shown = (await ddl.copyScript?.(s, copy))?.map((q) => q.text)
      expect(shown).toEqual([
        'BEGIN',
        'CREATE TABLE "main"."we ""ird" (id INTEGER PRIMARY KEY, name TEXT NOT NULL, city TEXT, zip TEXT, phone1 TEXT, phone2 TEXT, shout TEXT AS (upper(name)))',
        'INSERT INTO "main"."we ""ird" ("id", "name", "city", "zip", "phone1", "phone2") SELECT "id", "name", "city", "zip", "phone1", "phone2" FROM "main"."people"',
        'CREATE INDEX "main"."we ""ird_city" ON "we ""ird" (city)',
        'COMMIT',
      ])
      expect((await ddl.copy?.(s, copy))?.map((q) => q.text)).toEqual(shown)
      expect(await rows(s, 'SELECT id, shout FROM "we ""ird" ORDER BY id')).toEqual([
        ['1', 'ANN'],
        ['2', 'BOB'],
        ['5', 'CY'],
      ])
      // with its triggers when asked, and in place of a table that is there
      const again = await ddl.copy?.(s, {
        ...copy,
        content: 'structure',
        options: { dropTarget: 'true', triggers: 'true', indexes: 'false' },
      })
      expect(again?.map((q) => q.text.split(' ').slice(0, 2).join(' '))).toEqual([
        'BEGIN',
        'DROP TABLE',
        'CREATE TABLE',
        'CREATE TRIGGER',
        'COMMIT',
      ])
      expect(
        await rows(s, `SELECT name, tbl_name FROM sqlite_schema WHERE type = 'trigger' ORDER BY name`),
      ).toEqual([
        ['people_named', 'people'],
        ['we "ird_named', 'we "ird'],
      ])
      // records only, into the columns the two have in common
      script(ws.path('mine.db'), 'CREATE TABLE copied (name TEXT, extra INT, id INT)')
      await ddl.copy?.(s, { source, target: at('mine', 'copied'), content: 'data' })
      expect(await rows(s, 'SELECT id, name, extra FROM copied ORDER BY id')).toEqual([
        ['1', 'ann', null],
        ['2', 'bob', null],
        ['5', 'cy', null],
      ])
      expect(
        await kindOf(
          () => ddl.copy?.(s, { source, target: source, content: 'structure' }) as Promise<unknown>,
        ),
      ).toBe('other')
      expect(
        await kindOf(
          () =>
            ddl.copy?.(s, { source, target: at('mine', 'copied'), content: 'structure' }) as Promise<unknown>,
        ),
      ).toBe('conflict')
    } finally {
      s.release()
    }
  })

  it('takes its references into another file only when the records there keep them', async () => {
    for (const name of ['mine', 'shared'])
      script(
        ws.path(`${name}.db`),
        'DROP TABLE IF EXISTS pets',
        'DROP TABLE IF EXISTS pets_copy',
        'DROP TABLE IF EXISTS pets_free',
      )
    script(
      ws.path('mine.db'),
      'CREATE TABLE pets (id INTEGER PRIMARY KEY, owner INTEGER REFERENCES people (id), friend INT, FOREIGN KEY (friend) REFERENCES pets (id))',
      'INSERT INTO pets VALUES (1, 1, NULL), (2, 5, 1)',
    )
    const s = await open(ANN, 'mine')
    try {
      expect(await rows(s, 'PRAGMA foreign_keys')).toEqual([['1']])
      const copy = {
        source: at('mine', 'pets'),
        target: at('shared', 'pets'),
        content: 'structure_and_data' as const,
      }
      // the people of the other file are the same: the copy refers to them
      const shown = (await ddl.copyScript?.(s, copy))?.map((q) => q.text) ?? []
      expect(shown.map((t) => t.split(' ').slice(0, 2).join(' '))).toEqual([
        "ATTACH 'shared'",
        'PRAGMA foreign_keys',
        'BEGIN',
        'CREATE TABLE',
        'INSERT INTO',
        'PRAGMA "bma_copy_target".foreign_key_check',
        'COMMIT',
        'PRAGMA foreign_keys',
        'DETACH "bma_copy_target"',
      ])
      await ddl.copy?.(s, copy)
      expect(await rows(s, 'PRAGMA foreign_keys')).toEqual([['1']])
      const there = new DatabaseSync(ws.path('shared.db'))
      expect(there.prepare('SELECT count(*) AS n FROM pets').get()?.n).toBe(2)
      expect(there.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      // without the person a pet belongs to, or without the table of the people
      for (const gone of ['DELETE FROM people WHERE id = 5', 'DROP TABLE people']) {
        there.exec(`PRAGMA foreign_keys = OFF; DROP TABLE IF EXISTS pets; ${gone}`)
        const before = dump('shared.db')
        const refused = await ddl.copy?.(s, copy).then(
          () => null,
          (e: unknown) => engine.connector.normaliseError(e),
        )
        expect(refused?.kind, gone).toBe('constraint')
        expect(refused?.message).toContain('Nothing was changed')
        expect(dump('shared.db')).toEqual(before)
        expect(await attached(s)).toEqual(['main'])
        expect(await rows(s, 'PRAGMA foreign_keys')).toEqual([['1']])
        expect(s.transaction).toBe('idle')
      }
      there.close()
      // without its references it goes anywhere
      const free = { ...copy, target: at('shared', 'pets_free'), options: { foreignKeys: 'false' } }
      const text = (await ddl.copy?.(s, free))?.map((q) => q.text).join('\n') ?? ''
      expect(text).not.toContain('REFERENCES')
      expect(text).not.toContain('foreign_key')
      const made = dump('shared.db') as { schema: { name: string; sql: string }[] }
      expect(made.schema.find((r) => r.name === 'pets_free')?.sql).toBe(
        'CREATE TABLE "pets_free" (\n  id INTEGER PRIMARY KEY,\n  "owner" INTEGER,\n  friend INT\n)',
      )
    } finally {
      s.release()
      for (const name of ['mine', 'shared'])
        script(ws.path(`${name}.db`), 'DROP TABLE IF EXISTS pets', 'DROP TABLE IF EXISTS pets_free')
    }
  })

  it('goes into another file the person may change, attached by its name in the rules and detached again', async () => {
    const s = await open(ANN, 'mine')
    try {
      const copy = {
        source: at('mine', 'people'),
        target: at('shared', 'people_copy'),
        content: 'structure_and_data' as const,
      }
      const shown = (await ddl.copyScript?.(s, copy))?.map((q) => q.text) ?? []
      expect(shown[0]).toBe(`ATTACH 'shared' AS "bma_copy_target"`)
      expect(shown[shown.length - 1]).toBe('DETACH "bma_copy_target"')
      const before = dump('shared.db')
      // the preview attached the file to read what names are taken there, and changed nothing
      expect(await attached(s)).toEqual(['main'])
      expect(dump('shared.db')).toEqual(before)
      expect((await ddl.copy?.(s, copy))?.map((q) => q.text)).toEqual(shown)
      expect(await attached(s)).toEqual(['main'])
      const there = dump('shared.db') as { schema: { name: string }[]; data: unknown[][] }
      // the index has a name of its own there, where the source's name is taken
      expect(there.schema.map((r) => r.name)).toEqual([
        'people',
        'people_city',
        'people_copy',
        'people_copy_city',
        'people_named',
      ])
      expect(there.data[1]).toEqual(there.data[0])
      // a name that is taken there: nothing stays attached after the failure either
      expect(await kindOf(() => ddl.copy?.(s, copy) as Promise<unknown>)).toBe('conflict')
      expect(await attached(s)).toEqual(['main'])
    } finally {
      s.release()
    }
  })

  it.each([
    ['a file the person may open and not change', 'locked', 'permission'],
    ['a file that is read-only for everyone', 'fixed', 'permission'],
    ['a file the person does not see', 'hidden', 'not-found'],
    ['a name no rule has', 'nowhere', 'not-found'],
    ['a path instead of a name', OUTSIDE, 'not-found'],
    ['a path that climbs out', '../outside/secret.db', 'not-found'],
    ['a URI', `file:${OUTSIDE}?mode=rw`, 'not-found'],
    ['a new database in memory', ':memory:', 'not-found'],
  ])('is refused into %s, and nothing is attached or written', async (_what, database, kind) => {
    const s = await open(ANN, 'mine')
    try {
      const before = [...FILES.map((f) => dump(`${f}.db`)), readFileSync(OUTSIDE)]
      for (const content of ['structure_and_data', 'structure', 'data'] as const) {
        const copy = {
          source: at('mine', 'people'),
          target: at(database, content === 'data' ? 'people' : 'stolen'),
          content,
        }
        expect(await kindOf(() => ddl.copy?.(s, copy) as Promise<unknown>), content).toBe(kind)
        expect(await kindOf(() => ddl.copyScript?.(s, copy) as Promise<unknown>), content).toBe(kind)
      }
      expect(await attached(s)).toEqual(['main'])
      expect([...FILES.map((f) => dump(`${f}.db`)), readFileSync(OUTSIDE)]).toEqual(before)
    } finally {
      s.release()
    }
  })

  it('goes into the schema main of the other file and no other', async () => {
    const s = await open(ANN, 'mine')
    try {
      const target = ref(1, ['database', 'shared'], ['schema', 'temp'], ['table', 'x'])
      expect(
        await kindOf(
          () =>
            ddl.copy?.(s, { source: at('mine', 'people'), target, content: 'structure' }) as Promise<unknown>,
        ),
      ).toBe('other')
      // the rules hold for the attached file itself: what is attached read-only cannot be written to
      await rows(s, `ATTACH 'locked' AS l`)
      expect((await run(s, 'CREATE TABLE l.made (a)')).error?.kind).toBe('permission')
      await rows(s, 'DETACH l')
    } finally {
      s.release()
    }
  })
})

describe('the normalization wizard', () => {
  beforeEach(load)

  it('splits fields a key decides into a table of their own, all in one transaction', async () => {
    const s = await open(ANN, 'mine')
    try {
      const people = at('mine', 'people')
      expect(await norm.primaryKey(s, people)).toEqual(['id'])
      const step = {
        kind: 'split' as const,
        container: people,
        key: ['city'],
        dependents: ['zip'],
        target: 'cities',
      }
      const shown = (await norm.script(s, step)).map((q) => q.text)
      expect(shown).toEqual([
        'BEGIN',
        'CREATE TABLE "main"."cities" ("city" TEXT NOT NULL, "zip" TEXT, PRIMARY KEY ("city"))',
        'INSERT INTO "main"."cities" ("city", "zip") SELECT DISTINCT "city", "zip" FROM "main"."people"',
        'ALTER TABLE "main"."people" DROP COLUMN "zip"',
        'COMMIT',
      ])
      expect((await norm.apply(s, step)).map((q) => q.text)).toEqual(shown)
      expect(await rows(s, 'SELECT city, zip FROM cities ORDER BY city')).toEqual([
        ['Bonn', '53111'],
        ['Ulm', '89073'],
      ])
      // a key that is not one: the new table is not made, the source keeps its column
      const before = dump('mine.db')
      expect(
        await kindOf(() => norm.apply(s, { ...step, key: ['city'], dependents: ['name'], target: 'names' })),
      ).toBe('constraint')
      expect(dump('mine.db')).toEqual(before)
      expect(s.transaction).toBe('idle')
    } finally {
      s.release()
    }
  })

  it('moves a repeating group, writing the table again when a column cannot be dropped in place', async () => {
    const s = await open(ANN, 'mine')
    try {
      const people = at('mine', 'people')
      script(ws.path('mine.db'), 'CREATE INDEX people_phone ON people (phone1)')
      const step = {
        kind: 'move-group' as const,
        container: people,
        key: ['id'],
        group: ['phone1', 'phone2'],
        target: 'phones',
        field: 'phone',
      }
      const ran = (await norm.apply(s, step)).map((q) => q.text)
      expect(ran[0]).toBe('PRAGMA foreign_keys = OFF')
      expect(ran.slice(1, 4)).toEqual([
        'BEGIN',
        'CREATE TABLE "main"."phones" ("id" INTEGER, "phone" TEXT)',
        'INSERT INTO "main"."phones" ("id", "phone")\nSELECT "id", "phone1" AS "phone" FROM "main"."people" WHERE "phone1" IS NOT NULL\nUNION\nSELECT "id", "phone2" AS "phone" FROM "main"."people" WHERE "phone2" IS NOT NULL',
      ])
      expect(await rows(s, 'SELECT id, phone FROM phones ORDER BY 1, 2')).toEqual([
        ['1', '111'],
        ['2', '222'],
        ['2', '333'],
      ])
      expect((await rows(s, "SELECT name FROM pragma_table_info('people')")).map((r) => r[0])).toEqual([
        'id',
        'name',
        'city',
        'zip',
      ])
      expect(await rows(s, 'SELECT id, name, shout FROM people ORDER BY id')).toEqual([
        ['1', 'ann', 'ANN'],
        ['2', 'bob', 'BOB'],
        ['5', 'cy', 'CY'],
      ])
      expect(await rows(s, "SELECT name FROM sqlite_schema WHERE type = 'index' ORDER BY 1")).toEqual([
        ['people_city'],
      ])
    } finally {
      s.release()
    }
  })

  it('finds the fields a part of the key decides', async () => {
    const s = await open(ANN, 'mine')
    try {
      script(
        ws.path('mine.db'),
        'DROP TABLE IF EXISTS copied',
        'CREATE TABLE copied (a INT, b INT, of_a TEXT, of_both TEXT, PRIMARY KEY (a, b))',
        "INSERT INTO copied VALUES (1, 1, 'x', 'p'), (1, 2, 'x', 'q'), (2, 1, 'y', 'r')",
      )
      expect(await norm.partialDependencies(s, at('mine', 'copied'))).toEqual([
        { determinant: ['a'], dependents: ['of_a'] },
      ])
    } finally {
      s.release()
    }
  })
})

describe('find and replace', () => {
  beforeEach(load)

  it('replaces by a regular expression with groups, in values that are text', async () => {
    const s = await open(ANN, 'mine')
    try {
      script(
        ws.path('mine.db'),
        "INSERT INTO people (id, name, zip) VALUES (7, 'x', 89073), (8, 'y', x'3839')",
      )
      const zip = {
        container: at('mine', 'people'),
        field: ['zip'],
        find: '^(\\d\\d)(\\d+)$',
        replaceWith: '$2-$1',
        regex: true,
      }
      expect(await engine.data.replacePreview?.(s, zip)).toEqual([
        { original: '53111', replaced: '111-53', count: 1 },
        // a column of type TEXT stores a number as text: the 89073 given as a number is one of them
        { original: '89073', replaced: '073-89', count: 3 },
      ])
      expect((await engine.data.replaceText?.(s, zip))?.affected).toBe(4)
      // the bytes are what they were
      expect(await rows(s, 'SELECT id, typeof(zip), quote(zip) FROM people ORDER BY id')).toEqual([
        ['1', 'text', "'073-89'"],
        ['2', 'text', "'073-89'"],
        ['5', 'text', "'111-53'"],
        ['7', 'text', "'073-89'"],
        ['8', 'blob', "X'3839'"],
      ])
      expect(
        await kindOf(() => engine.data.replacePreview?.(s, { ...zip, find: '(' }) as Promise<unknown>),
      ).not.toBeNull()
      expect(
        await kindOf(() => engine.data.replaceText?.(s, { ...zip, field: ['shout'] }) as Promise<unknown>),
      ).toBe('other')
      expect(
        await kindOf(() => engine.data.replaceText?.(s, { ...zip, field: ['none'] }) as Promise<unknown>),
      ).toBe('not-found')
      expect(await kindOf(() => engine.data.replaceText?.(s, { ...zip, find: '' }) as Promise<unknown>)).toBe(
        'other',
      )
    } finally {
      s.release()
    }
  })

  it('keeps letter case where the column compares without it (phpMyAdmin 07ee973535)', async () => {
    const s = await open(ANN, 'mine')
    try {
      script(
        ws.path('mine.db'),
        'DROP TABLE IF EXISTS codes',
        'CREATE TABLE codes (id INTEGER PRIMARY KEY, code TEXT COLLATE NOCASE)',
        "INSERT INTO codes (code) VALUES ('AB1'), ('Ab1'), ('ab1'), ('Ab1')",
      )
      const req = {
        container: at('mine', 'codes'),
        field: ['code'],
        find: '[0-9]',
        replaceWith: 'X',
        regex: true,
      }
      expect(await engine.data.replacePreview?.(s, req)).toEqual([
        { original: 'AB1', replaced: 'ABX', count: 1 },
        { original: 'Ab1', replaced: 'AbX', count: 2 },
        { original: 'ab1', replaced: 'abX', count: 1 },
      ])
      expect((await engine.data.replaceText?.(s, req))?.affected).toBe(4)
      expect(await rows(s, 'SELECT code FROM codes ORDER BY id')).toEqual([
        ['ABX'],
        ['AbX'],
        ['abX'],
        ['AbX'],
      ])
    } finally {
      s.release()
    }
  })
})

describe('the table a statement would change', () => {
  it('is named as the catalogue names it, through an index, a trigger or a temporary table', async () => {
    const s = await open(ANN, 'mine')
    try {
      const changes = engine.feature('queryLanguage')?.changes
      if (changes === undefined) throw new Error('no changes')
      const of = async (text: string) =>
        (await changes(text, s)).map((c) => [
          c.container.path.map((p) => `${p.kind}:${p.name}`).join('/'),
          c.effect,
          c.operation,
        ])
      const people = 'database:mine/schema:main/table:people'
      expect(await of('insert or replace into PEOPLE (id) values (1)')).toEqual([[people, 'data', 'INSERT']])
      expect(await of('DROP INDEX people_city')).toEqual([[people, 'structure', 'DROP INDEX']])
      expect(await of('DROP TRIGGER IF EXISTS main.people_named')).toEqual([
        [people, 'structure', 'DROP TRIGGER'],
      ])
      expect(await of('CREATE TABLE fresh (a)')).toEqual([
        ['database:mine/schema:main/table:fresh', 'structure', 'CREATE TABLE'],
      ])
      expect(await of('CREATE TEMP VIEW v AS SELECT 1')).toEqual([
        ['database:mine/schema:temp/view:v', 'structure', 'CREATE VIEW'],
      ])
      await rows(s, 'CREATE TEMP TABLE people (x)')
      // SQLite finds the temporary table first
      expect(await of('DELETE FROM people')).toEqual([
        ['database:mine/schema:temp/table:people', 'data', 'DELETE'],
      ])
      expect(await of('DELETE FROM main.people')).toEqual([[people, 'data', 'DELETE']])
      for (const nothing of [
        'SELECT 1',
        'EXPLAIN DELETE FROM people',
        'DELETE FROM nowhere',
        'PRAGMA user_version = 1',
        'VACUUM',
        'WITH x AS (SELECT 1) SELECT * FROM x',
        'DROP INDEX nope',
      ])
        expect(await of(nothing), nothing).toEqual([])
    } finally {
      s.destroy()
    }
  })
})
