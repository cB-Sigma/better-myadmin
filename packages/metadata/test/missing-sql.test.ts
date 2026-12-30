import type * as fs from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { STORAGE_TABLE_DIRECTIVES, type StorageServer } from '../src/relation-parameters.ts'
import { createTablesSql, getCreateTableSqlQueries, sqlDir } from '../src/resources.ts'
import { ConfigStorage } from '../src/storage.ts'
import { FakeConn } from './fixtures.ts'

/**
 * create_tables.sql removed (the SQL directory is optional, phpMyAdmin FAQ 1.44) or without a CREATE
 * TABLE statement: fixPmaTables stops with a clear error instead of failing further down
 * (phpMyAdmin #17713, Relation::getCreateTableSqlQueries / ::fixPmaTables).
 */
const file = { state: 'present' as 'present' | 'missing' | 'empty' }
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  return {
    ...real,
    readFileSync: ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(path).endsWith('create_tables.sql')) {
        if (file.state === 'missing') {
          throw Object.assign(new Error(`ENOENT: no such file or directory, open '${String(path)}'`), {
            code: 'ENOENT',
          })
        }
        if (file.state === 'empty') return '-- nothing to create;\n'
      }
      return (real.readFileSync as (...a: unknown[]) => unknown)(path, ...rest)
    }) as typeof real.readFileSync,
  }
})

const server = (): StorageServer => ({
  user: 'pma',
  pmadb: 'phpmyadmin',
  MaxTableUiprefs: 100,
  DisableIS: false,
  ...(Object.fromEntries(STORAGE_TABLE_DIRECTIVES.map((d) => [d, ''])) as Record<
    (typeof STORAGE_TABLE_DIRECTIVES)[number],
    string
  >),
})

const MSGID =
  'The SQL file %s needed to create the phpMyAdmin configuration storage is missing or does not contain valid queries to do the setup.'

afterEach(() => {
  file.state = 'present'
})

describe('configuration storage without the SQL setup file', () => {
  it('a missing create_tables.sql reads as empty and yields no CREATE TABLE statement; a restored one is read again', () => {
    file.state = 'missing'
    expect(createTablesSql()).toBe('')
    expect(getCreateTableSqlQueries({})).toEqual({})
    file.state = 'present'
    expect(Object.keys(getCreateTableSqlQueries({}))).toContain('pma__bookmark')
  })

  for (const state of ['missing', 'empty'] as const) {
    it(`fixPmaTables(create) stops before USE with the error (${state} file); create = false is unaffected [p08-c38bab]`, async () => {
      file.state = state
      const conn = new FakeConn()
      const storage = new ConfigStorage(conn, server())
      const path = `${sqlDir()}create_tables.sql`
      expect(await storage.fixPmaTables('phpmyadmin')).toEqual({
        type: 'error',
        text: MSGID.replace('%s', path),
        msgid: MSGID,
        args: [path],
      })
      expect(conn.log.map((e) => e.kind)).not.toContain('selectDb')
      expect(conn.log.some((e) => e.sql.startsWith('CREATE'))).toBe(false)
      // the ZeroConf probe (create = false) does not read the file
      expect(await new ConfigStorage(new FakeConn(), server()).fixPmaTables('phpmyadmin', false)).toBeNull()
    })
  }
})
