import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@playwright/test'

/**
 * The browser tests of the query page and the edit grid on SQLite (`console.sqspec.ts`,
 * `grid.sqspec.ts`): the built SPA served by the real server over the files of
 * bma-sqlite.config.ts. No database server is needed. Each spec writes database files of its own
 * into the directory the server offers (console-fixtures.ts), so it does not depend on what the
 * shared fixture holds.
 *
 *   pnpm --filter @bettermyadmin/web build
 *   pnpm exec playwright test -c tests/e2e/sqlite/playwright.console.config.ts
 */
const repo = join(dirname(fileURLToPath(import.meta.url)), '../../..')
// a port of its own, which is also the directory of the files (bma-sqlite.config.ts): the suite of
// the pages can run beside this one
process.env.BMA_E2E_SQLITE_PORT ??= '8173'
const port = Number(process.env.BMA_E2E_SQLITE_PORT)
const chromium =
  process.env.PW_CHROMIUM ??
  process.env.BMA_CHROMIUM ??
  ['/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium'].find((p) =>
    existsSync(p),
  ) ??
  ''

export default defineConfig({
  testDir: '.',
  testMatch: ['console.sqspec.ts', 'grid.sqspec.ts', 'ops.sqspec.ts'],
  outputDir: join(repo, '.data/e2e-sqlite-console-results'),
  timeout: 60_000,
  retries: process.env.CI ? 2 : 0,
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    locale: 'en-US',
    viewport: { width: 1400, height: 900 },
    trace: 'retain-on-failure',
    ...(existsSync(chromium) ? { launchOptions: { executablePath: chromium } } : {}),
  },
  webServer: {
    command: `${join(repo, 'apps/server/node_modules/.bin/tsx')} ${join(repo, 'apps/server/src/main.ts')} --config ${join(repo, 'tests/e2e/sqlite/bma-sqlite.config.ts')} --port ${port} --host 127.0.0.1 --static ${join(repo, 'apps/web/dist')}`,
    url: `http://127.0.0.1:${port}/api/meta/health`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
