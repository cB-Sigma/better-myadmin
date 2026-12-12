import { defineConfig } from 'vitest/config'

/**
 * The tests of this package against a real SQL Server:
 *   BMA_MSSQL_HOST (default 127.0.0.1), BMA_MSSQL_PORT (default 14322),
 *   BMA_MSSQL_USER / BMA_MSSQL_PASSWORD (a sysadmin login; default sa / Bma-Dev-Pass-2026!),
 *   BMA_MSSQL_CONTAINER (optional): the Docker container of that server, for the differential test
 *   against the `sqlcmd` inside it (skipped without it).
 * They are not part of the repository's `unit` or `int` projects: run them with `pnpm test:mssql`,
 * once per SQL Server version (the `mssql` profile of docker/dev.compose.yml). Every file works in
 * a database of its own and drops it.
 */
export default defineConfig({
  test: {
    name: 'mssql',
    include: ['test/db/**/*.dbtest.ts'],
    testTimeout: 30000,
    hookTimeout: 90000,
    pool: 'forks',
    fileParallelism: false,
  },
})
