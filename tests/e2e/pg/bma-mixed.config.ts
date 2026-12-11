import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * A MySQL entry and a PostgreSQL entry, for the server choice of the PostgreSQL e2e suite. The
 * MySQL entry is never logged in to (its port answers nothing): only the list is looked at.
 */
export default {
  blowfish_secret: 'e2e-secret-e2e-secret-e2e-secret-0123',
  DataDir: mkdtempSync(join(tmpdir(), 'bma-e2e-mixed-')),
  ZeroConf: false,
  Servers: [
    { host: '127.0.0.1', port: 1, verbose: 'My one' },
    {
      host: process.env.BMA_PG_HOST ?? '127.0.0.1',
      port: Number(process.env.BMA_PG_PORT ?? 5419),
      engine: 'postgresql',
      verbose: 'PG two',
    },
  ],
}
