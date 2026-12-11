import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const api = (file: string) =>
  fileURLToPath(new URL(`../../../packages/engine-api/src/${file}`, import.meta.url))

/**
 * The spike's tests. Not a project of the repository's vitest.config.ts: run from the repository root with
 *   pnpm exec vitest run --config spikes/engine-document/engine/vitest.config.ts
 * `*.test.ts` need nothing; `*.dbtest.ts` need the bridge's dependencies installed (npm install in
 * ../bridge) and a MongoDB on BMA_MONGO_HOST:BMA_MONGO_PORT (default 127.0.0.1:27117) with the root
 * login BMA_MONGO_USER / BMA_MONGO_PASSWORD (default root / spike).
 */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  resolve: {
    alias: [
      { find: '@bettermyadmin/engine-api/conformance', replacement: api('conformance/index.ts') },
      { find: '@bettermyadmin/engine-api/server', replacement: api('server.ts') },
      { find: '@bettermyadmin/engine-api', replacement: api('index.ts') },
    ],
  },
  test: {
    include: ['test/**/*.test.ts', 'test/**/*.dbtest.ts'],
    testTimeout: 30000,
    hookTimeout: 60000,
    pool: 'forks',
    fileParallelism: false,
  },
})
