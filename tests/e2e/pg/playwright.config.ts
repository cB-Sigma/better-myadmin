import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@playwright/test'

/**
 * The PostgreSQL end-to-end suite (`pnpm test:e2e:pg`): the built SPA served by the real server
 * with a PostgreSQL server configured (BMA_PG_HOST/BMA_PG_PORT, default 127.0.0.1:5419; the roles
 * of docker/postgres). A second server process on the next port has a MySQL entry and a PostgreSQL
 * entry, for the server choice. The specs create their own database and drop it.
 * No MySQL server is needed or touched.
 */
const repo = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const port = Number(process.env.BMA_E2E_PG_PORT ?? 8151)
const chromium =
  process.env.PW_CHROMIUM ??
  process.env.BMA_CHROMIUM ??
  ['/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium'].find((p) =>
    existsSync(p),
  ) ??
  ''

export default defineConfig({
  testDir: '.',
  testMatch: ['**/*.pgspec.ts'],
  outputDir: join(repo, '.data/e2e-pg-results'),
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
  webServer: [
    { config: 'bma-pg.config.ts', port },
    { config: 'bma-mixed.config.ts', port: port + 1 },
  ].map((s) => ({
    command: `${join(repo, 'apps/server/node_modules/.bin/tsx')} ${join(repo, 'apps/server/src/main.ts')} --config ${join(repo, 'tests/e2e/pg', s.config)} --port ${s.port} --host 127.0.0.1 --static ${join(repo, 'apps/web/dist')}`,
    url: `http://127.0.0.1:${s.port}/api/meta/health`,
    reuseExistingServer: false,
    timeout: 60_000,
  })),
})
