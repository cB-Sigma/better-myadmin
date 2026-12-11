import { defineConfig } from 'vitest/config'

/**
 * The integration tests of this package, against a real PostgreSQL server:
 *   BMA_PG_HOST (default 127.0.0.1), BMA_PG_PORT (default 5432),
 *   BMA_PG_USER / BMA_PG_PASSWORD (a superuser; default postgres / postgres).
 * They are not part of the repository's `unit` or `int` projects: run them with `pnpm test:pg`,
 * once per PostgreSQL major.
 */
export default defineConfig({
  test: {
    name: 'pg',
    include: ['test/pg/**/*.pgtest.ts'],
    testTimeout: 30000,
    hookTimeout: 60000,
    // every file creates its own database; they still share one small server
    pool: 'forks',
    fileParallelism: false,
  },
})
