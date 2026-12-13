import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * One SQLite server for the SQLite e2e suite, over the files make-fixture.mjs writes (fresh at each
 * start) under SQLITE_ROOT. No database server is needed. `config` authentication: the server has
 * no accounts and the suite stands behind no gate.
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
      sqlite_directories: [{ path: join(SQLITE_ROOT, 'data'), recursive: true, read_only: false }],
      sqlite_files: [{ path: join(SQLITE_ROOT, 'fixed', 'archive.db'), name: 'archive' }],
    },
  ],
}
