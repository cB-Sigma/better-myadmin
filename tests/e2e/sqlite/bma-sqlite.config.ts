import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The SQLite e2e suite's servers, over the files make-fixture.mjs writes (fresh at each start)
 * under SQLITE_ROOT. No database server is needed.
 *
 *   1  `config` for one person (single_user): the pages, writable where its rules grant `e2e`
 *   2  `signon`, whose cookie the specs write themselves (people.ts): the per-person rules
 *   3  `signon` with the same cookie: an open directory holding entries with stricter rules
 */
export const SQLITE_ROOT = join(tmpdir(), `bma-e2e-sqlite-${process.env.BMA_E2E_SQLITE_PORT ?? 8171}`)

execFileSync(
  process.execPath,
  [
    '--disable-warning=ExperimentalWarning',
    join(dirname(fileURLToPath(import.meta.url)), 'make-fixture.mjs'),
    SQLITE_ROOT,
  ],
  { stdio: 'inherit' },
)

export default {
  blowfish_secret: 'e2e-secret-e2e-secret-e2e-secret-0123',
  DataDir: mkdtempSync(join(tmpdir(), 'bma-e2e-sqlite-data-')),
  ZeroConf: false,
  Servers: [
    {
      engine: 'sqlite',
      verbose: 'SQLite e2e',
      auth_type: 'config',
      user: 'e2e',
      single_user: true,
      sqlite_directories: [
        { path: join(SQLITE_ROOT, 'data'), recursive: true, read_only: false, allow: { write: 'e2e' } },
      ],
      sqlite_files: [{ path: join(SQLITE_ROOT, 'fixed', 'archive.db'), name: 'archive' }],
    },
    {
      engine: 'sqlite',
      verbose: 'SQLite people',
      auth_type: 'signon',
      SignonURL: 'https://sso.example.invalid/login',
      SignonSession: 'SignonPeople',
      sqlite_files: [
        // everyone signed in reads it; the writers group changes it
        {
          path: join(SQLITE_ROOT, 'data', 'shop.db'),
          name: 'shop',
          read_only: false,
          allow: { write: 'group:writers' },
        },
        // writable on disk and by its rule, but nobody is granted writing
        { path: join(SQLITE_ROOT, 'data', 'wal.db'), name: 'wal', read_only: false },
        // one person only: hidden from everyone else
        {
          path: join(SQLITE_ROOT, 'fixed', 'archive.db'),
          name: 'vault',
          allow: { open: 'boss@example.com' },
        },
      ],
    },
    {
      engine: 'sqlite',
      verbose: 'SQLite nested',
      auth_type: 'signon',
      SignonURL: 'https://sso.example.invalid/login',
      SignonSession: 'SignonPeople',
      // everyone signed in reads the directory, except what a narrower entry keeps
      sqlite_directories: [
        { path: join(SQLITE_ROOT, 'data'), recursive: true },
        { path: join(SQLITE_ROOT, 'data', 'nested'), name: 'nested', allow: { open: 'group:notes' } },
      ],
      sqlite_files: [
        { path: join(SQLITE_ROOT, 'data', 'shop.db'), name: 'shop', allow: { open: 'boss@example.com' } },
      ],
    },
  ],
}
