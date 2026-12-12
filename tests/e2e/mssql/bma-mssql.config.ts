import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * One SQL Server (BMA_MSSQL_HOST/BMA_MSSQL_PORT, default 127.0.0.1:14322) for the SQL Server e2e
 * suite. The test servers have a self-signed certificate: encrypted, not verified.
 */
export default {
  blowfish_secret: 'e2e-secret-e2e-secret-e2e-secret-0123',
  DataDir: mkdtempSync(join(tmpdir(), 'bma-e2e-mssql-')),
  ZeroConf: false,
  Servers: [
    {
      host: process.env.BMA_MSSQL_HOST ?? '127.0.0.1',
      port: Number(process.env.BMA_MSSQL_PORT ?? 14322),
      engine: 'mssql',
      trust_server_certificate: true,
      verbose: 'SQL Server e2e',
    },
  ],
}
