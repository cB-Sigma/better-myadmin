import { defineConfig } from 'vitest/config'

/**
 * The tests of this package against a real MySQL or MariaDB server:
 *   BMA_TEST_HOST (default 127.0.0.1), BMA_TEST_PORT (default 3306),
 *   BMA_TEST_USER / BMA_TEST_PASSWORD (an account that may create databases; default root / root),
 *   BMA_DB_PREFIX (default bma_eng): what every database of a run is named after.
 * They are not part of the repository's `unit` or `int` projects: run them with `pnpm test:db`,
 * once per server. Every file works in databases of its own and drops them; nothing global is set.
 */
export default defineConfig({
  test: {
    name: 'mysql-db',
    include: ['test/db/**/*.dbtest.ts'],
    testTimeout: 30000,
    hookTimeout: 60000,
    pool: 'forks',
    fileParallelism: false,
  },
})
