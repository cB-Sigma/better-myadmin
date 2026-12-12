/**
 * The batch splitter of packages/mssql-sql against the sqlcmd of the server under test: the
 * recorded batches (packages/mssql-sql/test/fixtures/sqlcmd-sent.json) are what this sqlcmd sends
 * too. Runs only when BMA_MSSQL_CONTAINER names the server's container.
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CREDS } from './support.ts'

const container = process.env.BMA_MSSQL_CONTAINER ?? ''

describe('sqlcmd', () => {
  it.skipIf(container === '')(
    'cuts the recorded scripts into the recorded batches',
    () => {
      const r = spawnSync('pnpm', ['exec', 'tsx', 'scripts/sqlcmd-oracle.ts', '--check'], {
        cwd: fileURLToPath(new URL('../../../mssql-sql/', import.meta.url)),
        env: { ...process.env, BMA_MSSQL_CONTAINER: container, BMA_MSSQL_PASSWORD: CREDS.password },
        encoding: 'utf8',
      })
      expect(`${r.stdout}${r.stderr}`).toMatch(/sqlcmd agrees with the record/)
      expect(r.status).toBe(0)
    },
    120_000,
  )
})
