import { defineConfig } from 'vitest/config'

/**
 * The tests of this package against real database files, opened by the SQLite that Node carries
 * (`node:sqlite`): no server and no container. They are not part of the repository's `unit`
 * project because every connection is a process of its own: run them with `pnpm test:sqlite`.
 * Every file works in a directory of its own under the system's temporary directory and removes it.
 *   BMA_SQLITE3 (optional): the `sqlite3` shell to compare definitions with (default: `sqlite3` on
 *   the PATH; the comparison is skipped when there is none).
 */
export default defineConfig({
  test: {
    name: 'sqlite',
    include: ['test/db/**/*.dbtest.ts'],
    testTimeout: 30000,
    hookTimeout: 60000,
    pool: 'forks',
    fileParallelism: false,
  },
})
