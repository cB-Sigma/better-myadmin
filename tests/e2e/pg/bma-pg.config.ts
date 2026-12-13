import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** One PostgreSQL server (BMA_PG_HOST/BMA_PG_PORT, default 127.0.0.1:5419) for the PostgreSQL e2e suite. */
export default {
  blowfish_secret: 'e2e-secret-e2e-secret-e2e-secret-0123',
  DataDir: mkdtempSync(join(tmpdir(), 'bma-e2e-pg-')),
  // the query history of a person is kept in the data directory (store.pgspec.ts)
  QueryHistoryDB: true,
  ZeroConf: false,
  Servers: [
    {
      host: process.env.BMA_PG_HOST ?? '127.0.0.1',
      port: Number(process.env.BMA_PG_PORT ?? 5419),
      engine: 'postgresql',
      verbose: 'PG e2e',
    },
  ],
}
