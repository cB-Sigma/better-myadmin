import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@playwright/test'

/**
 * The browser tests of the query page and the edit grid on a SQL Server
 * (`playwright test -c tests/e2e/mssql/playwright.console.config.ts`, after the web app was
 * built): the built SPA served by the real server with one SQL Server configured
 * (BMA_MSSQL_HOST/BMA_MSSQL_PORT, default 127.0.0.1:14322; `docker compose -f
 * docker/dev.compose.yml --profile mssql up -d mssql2022`). Run once per server version. The specs
 * create their own database (`bmac_e2e_…`) and drop it.
 */
const repo = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const port = Number(process.env.BMA_E2E_MSSQL_CONSOLE_PORT ?? 8161)
const chromium =
  process.env.PW_CHROMIUM ??
  process.env.BMA_CHROMIUM ??
  ['/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium'].find((p) =>
    existsSync(p),
  ) ??
  ''

export default defineConfig({
  testDir: '.',
  testMatch: ['console.msspec.ts', 'grid.msspec.ts'],
  outputDir: join(repo, '.data/e2e-mssql-console-results'),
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
    command: `${join(repo, 'apps/server/node_modules/.bin/tsx')} ${join(repo, 'apps/server/src/main.ts')} --config ${join(repo, 'tests/e2e/mssql/bma-mssql.config.ts')} --port ${port} --host 127.0.0.1 --static ${join(repo, 'apps/web/dist')}`,
    url: `http://127.0.0.1:${port}/api/meta/health`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
