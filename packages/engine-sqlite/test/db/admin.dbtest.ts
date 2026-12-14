import { DatabaseSync } from 'node:sqlite'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import type { Engine, MaintenancePort, Session, SettingsPort } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSqliteEngine } from '../../src/server/index.ts'
import { collect, inDatabase, request, run, script, workspace } from './support.ts'

/**
 * Maintenance and settings of a database file: the checks on any file the person may open, what
 * changes the file on a file they may write only; the PRAGMA values kept in the file changed there,
 * those of a connection shown and never changed for the pool.
 */
const ws = workspace('admin')
const SERVER = {
  index: 1,
  engine: 'sqlite',
  sqlite_directories: [
    { path: ws.path('rw'), read_only: false, allow: { write: '*' } },
    { path: ws.path('ro'), name: 'ro', read_only: true },
  ],
}

let engine: Engine
let maintenance: MaintenancePort
let settings: SettingsPort
const sessions: Session[] = []

async function open(database: string): Promise<Session> {
  const s = await engine.connector.openDedicated(request(SERVER, inDatabase(database)))
  sessions.push(s)
  return s
}
const db = (name: string): ObjectRef => ({ server: 1, path: [{ kind: 'database', name }] })
const table = (database: string, name: string, kind = 'table'): ObjectRef => ({
  server: 1,
  path: [
    { kind: 'database', name: database },
    { kind: 'schema', name: 'main' },
    { kind, name },
  ],
})

beforeAll(() => {
  engine = createSqliteEngine()
  maintenance = engine.feature('maintenance') as MaintenancePort
  settings = engine.feature('settings') as SettingsPort
  const shop = [
    'PRAGMA foreign_keys = OFF',
    'CREATE TABLE p (id INTEGER PRIMARY KEY, name TEXT)',
    'CREATE TABLE c (id INTEGER PRIMARY KEY, p INTEGER REFERENCES p (id))',
    'CREATE INDEX c_p ON c (p)',
    'CREATE VIEW v AS SELECT * FROM p',
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) INSERT INTO p (name) SELECT 'n' || i || zeroblob(200) FROM n`,
    'INSERT INTO c (p) VALUES (1), (2), (999)',
    'DELETE FROM p WHERE id > 100',
  ]
  script(ws.path('rw', 'shop.db'), ...shop)
  script(ws.path('ro', 'shop.db'), ...shop)
})

afterAll(async () => {
  for (const s of sessions) s.release()
  await engine.connector.closeAll()
  ws.cleanup()
})

describe('maintenance', () => {
  it('offers the checks everywhere and what writes on a writable file only', async () => {
    const rw = await open('shop.db')
    const ro = await open('ro/shop.db')
    const ids = async (s: Session, ref: ObjectRef) => (await maintenance.operations(s, ref)).map((o) => o.id)
    expect(await ids(rw, db('shop.db'))).toEqual([
      'integrity_check',
      'quick_check',
      'foreign_key_check',
      'analyze',
      'optimize',
      'reindex',
      'vacuum',
    ])
    expect(await ids(ro, db('ro/shop.db'))).toEqual(['integrity_check', 'quick_check', 'foreign_key_check'])
    expect(await ids(rw, table('shop.db', 'c'))).toEqual([
      'integrity_check',
      'quick_check',
      'foreign_key_check',
      'analyze',
      'reindex',
    ])
    expect(await ids(rw, table('shop.db', 'v', 'view'))).toEqual([])
    // what is not offered is refused when it is asked for all the same
    const refused = await collect(maintenance.run(ro, db('ro/shop.db'), 'vacuum')).catch(
      (e: Error) => e.message,
    )
    expect(refused).toMatch(/read-only/)
    expect(() => maintenance.statement?.(ro, db('ro/shop.db'), 'vacuum')).toThrow(/read-only/)
  })

  it('shows the statement it runs, and the rows of a check', async () => {
    const s = await open('shop.db')
    expect(maintenance.statement?.(s, db('shop.db'), 'integrity_check', { maxErrors: '5' })?.text).toBe(
      'PRAGMA "main".integrity_check(5)',
    )
    expect(maintenance.statement?.(s, table('shop.db', 'c'), 'foreign_key_check')?.text).toBe(
      'PRAGMA "main".foreign_key_check("c")',
    )
    const ok = await collect(maintenance.run(s, db('shop.db'), 'integrity_check'))
    expect(ok.find((i) => i.kind === 'rows')).toMatchObject({ rows: [['ok']] })
    const fk = await collect(maintenance.run(s, db('shop.db'), 'foreign_key_check'))
    expect(fk.find((i) => i.kind === 'rows')).toMatchObject({ rows: [['c', '3', 'p', '0']] })
    expect(() => maintenance.statement?.(s, db('shop.db'), 'integrity_check', { maxErrors: 'x' })).toThrow()
    expect(() => maintenance.statement?.(s, db('shop.db'), 'drop_everything')).toThrow(/no maintenance/)
  })

  it('VACUUM gives the free pages back; ANALYZE writes its statistics', async () => {
    const s = await open('shop.db')
    const free = async () => Number((await run(s, 'PRAGMA freelist_count')).rows[0]?.[0])
    expect(await free()).toBeGreaterThan(0)
    const items = await collect(maintenance.run(s, db('shop.db'), 'vacuum'))
    expect(items.filter((i) => i.kind === 'error')).toEqual([])
    expect(await free()).toBe(0)
    await collect(maintenance.run(s, table('shop.db', 'c'), 'analyze'))
    expect((await run(s, `SELECT tbl FROM sqlite_stat1 WHERE tbl = 'c' LIMIT 1`)).rows).toEqual([['c']])
  })

  it('an overview of the tables: their sizes and pages', async () => {
    const s = await open('shop.db')
    const t = await maintenance.overview?.(s, db('shop.db'))
    expect(t?.columns.map((c) => c.name)).toEqual([
      'Table',
      'Type',
      'Data (bytes)',
      'Indexes (bytes)',
      'Pages',
    ])
    const c = t?.rows.find((r) => r[0] === 'c')
    expect(Number(c?.[3])).toBeGreaterThan(0)
    expect(t?.rows.map((r) => r[0])).toEqual(['c', 'p'])
  })
})

describe('settings', () => {
  it('lists the PRAGMA values, those of the file editable where it is writable', async () => {
    const rw = await settings.list(await open('shop.db'))
    const byName = new Map(rw.map((r) => [r.name, r]))
    expect(byName.get('journal_mode')).toMatchObject({ value: 'delete', editable: true })
    expect(byName.get('auto_vacuum')).toMatchObject({ value: 'none', editable: true })
    expect(byName.get('synchronous')).toMatchObject({ value: 'full', editable: false })
    expect(byName.get('foreign_keys')).toMatchObject({ editable: false })
    expect(byName.get('cache_size')?.value).toMatch(/^-?\d+$/)
    expect(byName.get('busy_timeout')?.value).toMatch(/^\d+$/)
    const ro = await settings.list(await open('ro/shop.db'))
    expect(ro.every((r) => !r.editable)).toBe(true)
  })

  it('changes what the file keeps, with the statements it shows first', async () => {
    const s = await open('shop.db')
    expect((await settings.preview?.(s, 'user_version', '7'))?.map((q) => q.text)).toEqual([
      'PRAGMA main.user_version = 7',
    ])
    expect((await settings.preview?.(s, 'auto_vacuum', 'full'))?.map((q) => q.text)).toEqual([
      'PRAGMA main.auto_vacuum = full',
      'VACUUM main',
    ])
    await settings.set?.(s, 'user_version', '7')
    await settings.set?.(s, 'application_id', '-12')
    await settings.set?.(s, 'journal_mode', 'wal')
    await settings.set?.(s, 'auto_vacuum', 'incremental')
    const file = new DatabaseSync(ws.path('rw', 'shop.db'), { readOnly: true })
    expect(file.prepare('PRAGMA user_version').get()).toEqual({ user_version: 7 })
    expect(file.prepare('PRAGMA application_id').get()).toEqual({ application_id: -12 })
    expect(file.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    expect(file.prepare('PRAGMA auto_vacuum').get()).toEqual({ auto_vacuum: 2 })
    file.close()
    await settings.set?.(s, 'journal_mode', 'delete')
  })

  it('refuses what is not a value of the setting, a setting of one connection, and a read-only file', async () => {
    const s = await open('shop.db')
    await expect(settings.preview!(s, 'journal_mode', 'off')).rejects.toThrow(/one of/)
    await expect(settings.preview!(s, 'user_version', '1; DROP TABLE p')).rejects.toThrow(/whole number/)
    await expect(settings.preview!(s, 'user_version', '99999999999')).rejects.toThrow(/between/)
    await expect(settings.preview!(s, 'synchronous', 'off')).rejects.toThrow(/one connection/)
    await expect(settings.preview!(s, 'temp_store_directory', '/tmp')).rejects.toThrow(/no setting/)
    await expect(settings.set!(await open('ro/shop.db'), 'user_version', '1')).rejects.toThrow(/read-only/)
  })

  it('has none for the session of the server itself, and no write on a read-only file', async () => {
    const server = await engine.connector.openDedicated(request(SERVER, { level: 'server' }))
    sessions.push(server)
    const caps = await engine.capabilities(server)
    expect(caps.has('settings')).toBe(false)
    expect(caps.has('maintenance')).toBe(true)
    const ro = await engine.capabilities(await open('ro/shop.db'))
    expect(ro.has('settings')).toBe(true)
    expect(ro.has('settings.write')).toBe(false)
    await expect(settings.list(server)).rejects.toThrow(/of a database/)
  })
})
