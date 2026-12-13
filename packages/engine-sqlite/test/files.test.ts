import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  DEFAULT_EXTENSIONS,
  FileRuleError,
  allowedBy,
  listDatabaseFiles,
  readFileSettings,
  readOnlyUri,
  resolveDatabase,
  rulesForPerson,
  sameFile,
} from '../src/server/files.ts'

/** The file rules alone, without a database: what the settings mean and which names they give. */
const root = mkdtempSync(join(tmpdir(), 'bma-sqlite-rules-'))
const at = (...p: string[]) => join(root, ...p)

beforeAll(() => {
  for (const d of ['data/sub/deeper', 'elsewhere', 'locked']) mkdirSync(at(d), { recursive: true })
  for (const f of [
    'data/a.db',
    'data/B.SQLITE',
    'data/c.txt',
    'data/sub/d.db3',
    'data/sub/deeper/e.sqlite3',
    'elsewhere/x.db',
    'locked/l.db',
  ])
    writeFileSync(at(f), '')
  symlinkSync(at('elsewhere', 'x.db'), at('data', 'link.db'))
  symlinkSync(at('elsewhere'), at('data', 'sub', 'away'))
  symlinkSync(at('data'), at('alias'))
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

const kindOf = (f: () => unknown): string => {
  try {
    f()
    return 'ok'
  } catch (e) {
    return e instanceof FileRuleError ? e.kind : `threw ${String(e)}`
  }
}

describe('reading the settings', () => {
  it('gives every rule its defaults', () => {
    const s = readFileSettings({
      sqlite_files: [{ path: at('data', 'a.db') }],
      sqlite_directories: [{ path: at('data') }],
    })
    // read-only unless the rule says otherwise
    // and open to everyone signed in, writable by nobody, unless an allow block says otherwise
    const allow = { open: null, write: [] }
    expect(s.files).toEqual([{ path: at('data', 'a.db'), name: null, readOnly: true, allow }])
    expect(s.directories).toEqual([
      {
        path: at('data'),
        prefix: '',
        extensions: [...DEFAULT_EXTENSIONS],
        recursive: false,
        readOnly: true,
        allow,
      },
    ])
    expect(readFileSettings({})).toEqual({ files: [], directories: [] })
  })

  it('reads extensions with or without case, and requires their dot', () => {
    const s = readFileSettings({ sqlite_directories: [{ path: at('data'), extensions: ['.DB', '.Sqlite'] }] })
    expect(s.directories[0]?.extensions).toEqual(['.db', '.sqlite'])
    const one = readFileSettings({ sqlite_directories: [{ path: at('data'), extensions: '.db, .SQLITE3' }] })
    expect(one.directories[0]?.extensions).toEqual(['.db', '.sqlite3'])
    expect(
      kindOf(() => readFileSettings({ sqlite_directories: [{ path: at('data'), extensions: ['db'] }] })),
    ).toBe('config')
    expect(
      kindOf(() => readFileSettings({ sqlite_directories: [{ path: at('data'), extensions: [] }] })),
    ).toBe('config')
  })

  it.each([
    ['a rule that is no record', { sqlite_files: ['/x.db'] }],
    ['a list that is no list', { sqlite_directories: { path: '/x' } }],
    ['a relative path', { sqlite_files: [{ path: 'x.db' }] }],
    ['a path with a NUL', { sqlite_files: [{ path: '/x\0.db' }] }],
    ['a URI', { sqlite_files: [{ path: 'file:/x.db' }] }],
    ['no path', { sqlite_files: [{ name: 'x' }] }],
    ['a misspelt key', { sqlite_files: [{ path: '/x.db', readOnly: true }] }],
    ['a key of the other kind of rule', { sqlite_files: [{ path: '/x.db', recursive: true }] }],
    ['a switch that is no boolean', { sqlite_directories: [{ path: '/x', read_only: 'no' }] }],
    ['a name with a parent directory', { sqlite_files: [{ path: '/x.db', name: '../x' }] }],
    ['a name with a backslash', { sqlite_directories: [{ path: '/x', name: 'a\\b' }] }],
    ['extensions that are no text', { sqlite_directories: [{ path: '/x', extensions: [1] }] }],
  ])('refuses %s', (_what, settings) => {
    expect(kindOf(() => readFileSettings(settings))).toBe('config')
  })
})

describe('listing', () => {
  it('lists the files of a directory by extension, without descending', () => {
    const s = readFileSettings({ sqlite_directories: [{ path: at('data') }] })
    expect(listDatabaseFiles(s).map((d) => d.name)).toEqual(['B.SQLITE', 'a.db'])
  })

  it('descends when the rule says so, never through a link', () => {
    const s = readFileSettings({ sqlite_directories: [{ path: at('data'), recursive: true, name: 'all' }] })
    expect(listDatabaseFiles(s).map((d) => d.name)).toEqual([
      'all/B.SQLITE',
      'all/a.db',
      'all/sub/d.db3',
      'all/sub/deeper/e.sqlite3',
    ])
  })

  it('lists a file under its name, once', () => {
    const s = readFileSettings({
      sqlite_files: [{ path: at('data', 'c.txt'), name: 'notes' }, { path: at('data', 'a.db') }],
      sqlite_directories: [{ path: at('data') }],
    })
    const names = listDatabaseFiles(s).map((d) => d.name)
    expect(names.filter((n) => n === 'a.db')).toHaveLength(1)
    expect(names).toContain('notes')
  })

  it('skips a rule whose directory is not there', () => {
    const s = readFileSettings({ sqlite_directories: [{ path: at('nowhere') }, { path: at('data') }] })
    expect(listDatabaseFiles(s).map((d) => d.name)).toEqual(['B.SQLITE', 'a.db'])
  })
})

describe('resolving a name', () => {
  const s = () =>
    readFileSettings({
      sqlite_files: [
        { path: at('elsewhere', 'x.db'), name: 'x' },
        { path: at('data', 'link.db'), name: 'linked' },
      ],
      sqlite_directories: [
        { path: at('data'), read_only: false },
        { path: at('data'), name: 'deep', recursive: true },
        { path: at('alias'), name: 'alias' },
        { path: at('locked'), name: 'ro', read_only: true },
      ],
    })

  it('gives the real path of an allowed file', () => {
    expect(resolveDatabase(s(), 'a.db')).toMatchObject({
      name: 'a.db',
      path: at('data', 'a.db'),
      readOnly: false,
    })
    expect(resolveDatabase(s(), 'x').path).toBe(at('elsewhere', 'x.db'))
    expect(resolveDatabase(s(), 'deep/sub/d.db3').path).toBe(at('data', 'sub', 'd.db3'))
    // a rule's own directory may be a link: it is the administrator's
    expect(resolveDatabase(s(), 'alias/a.db').path).toBe(at('data', 'a.db'))
    expect(resolveDatabase(s(), 'ro/l.db').readOnly).toBe(true)
  })

  it.each([
    ['..', 'refused|not-found'],
    ['../elsewhere/x.db', 'refused|not-found'],
    ['deep/../a.db', 'refused|not-found'],
    ['deep/sub/../../a.db', 'refused|not-found'],
    ['/etc/passwd', 'refused|not-found'],
    ['sub/d.db3', 'not-found'],
    ['c.txt', 'not-found'],
    ['x.db', 'not-found'],
    ['link.db', 'refused'],
    ['linked', 'refused'],
    ['deep/sub/away/x.db', 'refused'],
    ['deep/sub', 'not-found'],
    ['nothing.db', 'not-found'],
    ['', 'refused|not-found'],
    ['a.db/', 'refused|not-found'],
    ['./a.db', 'refused|not-found'],
    ['a.db\0', 'refused|not-found'],
    ['file:a.db', 'refused|not-found'],
    [':memory:', 'refused|not-found'],
  ])('does not resolve %j', (name, kinds) => {
    expect(kinds.split('|')).toContain(kindOf(() => resolveDatabase(s(), name)))
  })

  it('makes a database read-only when it cannot be written to', () => {
    // root writes anywhere; the rule is what counts there
    if (process.getuid?.() === 0) return
    chmodSync(at('locked'), 0o555)
    try {
      const open = readFileSettings({ sqlite_directories: [{ path: at('locked'), read_only: false }] })
      expect(resolveDatabase(open, 'l.db').readOnly).toBe(true)
    } finally {
      chmodSync(at('locked'), 0o755)
    }
  })

  it('sees that a file was replaced after it was resolved', () => {
    const file = resolveDatabase(s(), 'a.db')
    expect(sameFile(file)).toBe(true)
    expect(sameFile({ ...file, ino: file.ino + 1 })).toBe(false)
    expect(sameFile({ ...file, path: at('data', 'gone.db') })).toBe(false)
  })

  it('writes a read-only URI that names the same path whatever characters it has', () => {
    expect(readOnlyUri('/data/a.db')).toBe('file:/data/a.db?mode=ro')
    const odd = readOnlyUri('/da ta/a?b#c%d.db')
    expect(odd.endsWith('?mode=ro')).toBe(true)
    expect(odd.slice(5, -8)).not.toMatch(/[?# ]/)
    expect(decodeURIComponent(odd.slice(5, -8))).toBe('/da ta/a?b#c%d.db')
  })
})

describe('the people of a rule', () => {
  const person = { user: 'ann', email: 'Ann@Example.org', groups: ['staff', 'dba'] }

  it('reads an allow block of one name or a list of names', () => {
    const s = readFileSettings({
      sqlite_files: [{ path: at('data', 'a.db'), allow: { open: 'ann', write: [' group:dba ', '*'] } }],
    })
    expect(s.files[0]?.allow).toEqual({ open: ['ann'], write: ['group:dba', '*'] })
  })

  it.each([
    ['an unknown key', { read: ['ann'] }],
    ['a list that is not one', { open: 3 }],
    ['an entry that is not text', { write: [true] }],
    ['an empty entry', { open: [' '] }],
    ['a group without a name', { write: 'group:' }],
    ['a block that is not a record', ['ann']],
  ])('refuses %s', (_what, allow) => {
    expect(() => readFileSettings({ sqlite_files: [{ path: at('data', 'a.db'), allow }] })).toThrow(
      FileRuleError,
    )
  })

  it('matches users exactly, addresses without case, groups by name and * for everyone', () => {
    expect(allowedBy(['ann'], person)).toBe(true)
    expect(allowedBy(['Ann'], person)).toBe(false)
    expect(allowedBy(['ann@example.ORG'], person)).toBe(true)
    expect(allowedBy(['group:dba'], person)).toBe(true)
    expect(allowedBy(['group:DBA'], person)).toBe(false)
    expect(allowedBy(['*'], person)).toBe(true)
    expect(allowedBy([], person)).toBe(false)
    // a group entry is not a user name
    expect(allowedBy(['group:ann'], person)).toBe(false)
  })

  it('leaves out what a person may not open and makes read-only what they may not write', () => {
    const settings = readFileSettings({
      sqlite_files: [
        { path: at('data', 'a.db'), name: 'mine', read_only: false, allow: { open: 'bob', write: 'ann' } },
        { path: at('data', 'b.db'), name: 'theirs', read_only: false, allow: { open: 'bob' } },
        { path: at('data', 'c.db'), name: 'all', read_only: false },
      ],
      sqlite_directories: [
        { path: at('data'), read_only: false, allow: { open: 'group:staff', write: 'group:dba' } },
      ],
    })
    const mine = rulesForPerson(settings, person)
    expect(mine.files.map((f) => [f.name, f.readOnly])).toEqual([
      ['mine', false],
      ['all', true],
    ])
    expect(mine.directories.map((d) => d.readOnly)).toEqual([false])
    const stranger = rulesForPerson(settings, { user: 'eve', groups: [] })
    expect(stranger.files.map((f) => f.name)).toEqual(['all'])
    expect(stranger.directories).toEqual([])
    expect(rulesForPerson(settings, undefined)).toEqual({ files: [], directories: [] })
  })
})
