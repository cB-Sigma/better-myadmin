import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@playwright/test'
import { MSSQL_INDEX, SQLITE } from './servers.ts'

/**
 * Production smoke test: BetterMyAdmin run the way a release is, then logged in to and browsed
 * against MySQL (BMA_TEST_HOST/PORT, default 127.0.0.1:3306, root/root).
 *
 *   BMA_SMOKE=bundle (default, `pnpm test:smoke`): `pnpm build` output started with
 *     `node apps/server/bin/bettermyadmin.mjs` from a scratch directory holding a
 *     bettermyadmin.config.json (the config file loader)
 *   BMA_SMOKE=docker (`pnpm test:smoke:docker`): the Dockerfile built (BMA_SMOKE_BUILD_ARGS adds
 *     `docker build` arguments, e.g. `--secret id=ca,src=ca.pem` behind a TLS-intercepting proxy)
 *     and run with the phpMyAdmin image's variables (PMA_HOST, PMA_PORT, APACHE_PORT, UPLOAD_LIMIT)
 *
 * A SQLite server is the second server: a directory of database files written here (SQLITE_DIR),
 * opened read-only by a connection process of the server's own. In the docker mode the directory is
 * mounted read-only and named with BMA_SQLITE_DIRECTORY / BMA_SQLITE_AUTH, as the documentation says.
 * BMA_SMOKE_SQLITE=0 leaves it out.
 *
 * A SQL Server is the next server (BMA_SMOKE_MSSQL_HOST/PORT, default 127.0.0.1:14322, sa and the
 * password of docker/dev.compose.yml): the image and the bundle carry its driver. BMA_SMOKE_MSSQL=0
 * leaves it out. In the docker mode it is set with BMA__Servers__<n>__… variables.
 */
const repo = join(dirname(fileURLToPath(import.meta.url)), '../..')
const port = Number(process.env.BMA_SMOKE_PORT ?? 8469)
const mode = process.env.BMA_SMOKE ?? 'bundle'
const db = {
  host: process.env.BMA_TEST_HOST ?? '127.0.0.1',
  port: Number(process.env.BMA_TEST_PORT ?? 3306),
}
export const MSSQL = {
  enabled: process.env.BMA_SMOKE_MSSQL !== '0',
  host: process.env.BMA_SMOKE_MSSQL_HOST ?? '127.0.0.1',
  port: Number(process.env.BMA_SMOKE_MSSQL_PORT ?? 14322),
}
/** the files of the SQLite server, written before the server starts */
const SQLITE_DIR = join(repo, '.data/smoke-sqlite')

/**
 * The directory itself is kept: Playwright reads this configuration again in its worker, while the
 * container has it mounted, and a directory made anew would leave the mount on the removed one.
 * The file is written beside its place and renamed over it.
 */
function writeSqliteFiles(): void {
  mkdirSync(SQLITE_DIR, { recursive: true })
  const next = join(SQLITE_DIR, `.smoke-${process.pid}.tmp`)
  rmSync(next, { force: true })
  // node:sqlite in a process of its own, as the server keeps it out of its own
  execFileSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '-e',
      `const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync(process.argv[1]);
       d.exec("CREATE TABLE fruit (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO fruit (name) VALUES ('apple'), ('banana'), ('cherry')");
       d.close()`,
      next,
    ],
    { stdio: 'inherit' },
  )
  // the container's user reads the files of the mounted directory
  chmodSync(SQLITE_DIR, 0o755)
  chmodSync(next, 0o644)
  renameSync(next, join(SQLITE_DIR, 'smoke.db'))
}
if (SQLITE.enabled) writeSqliteFiles()

const sqliteServer = {
  engine: 'sqlite',
  verbose: 'Smoke SQLite',
  auth_type: 'config',
  single_user: true,
  sqlite_directories: [{ path: SQLITE_DIR }],
}

/** the SQL Server: the test servers have a certificate they signed themselves */
const mssqlServer = {
  engine: 'mssql',
  host: MSSQL.host,
  port: MSSQL.port,
  trust_server_certificate: true,
  verbose: 'Smoke SQL Server',
}
const chromium =
  process.env.PW_CHROMIUM ?? process.env.BMA_CHROMIUM ?? '/opt/pw-browsers/chromium-1194/chrome-linux/chrome'

function bundleCommand(): string {
  // a release directory: only the config file, no checkout around it
  const dir = join(repo, '.data/smoke')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'bettermyadmin.config.json'),
    JSON.stringify(
      {
        Servers: [
          { host: db.host, port: db.port, auth_type: 'cookie' },
          ...(SQLITE.enabled ? [sqliteServer] : []),
          ...(MSSQL.enabled ? [mssqlServer] : []),
        ],
        DataDir: join(dir, 'data'),
        Listen: { host: '127.0.0.1', port },
      },
      null,
      2,
    ),
  )
  return `cd ${dir} && exec node ${join(repo, 'apps/server/bin/bettermyadmin.mjs')}`
}

/** the docker mode's container: removed by global-teardown.ts (the CLI does not always pass the stop on) */
export const SMOKE_CONTAINER = `bma-smoke-${port}`

function dockerCommand(): string {
  const image = 'bettermyadmin:smoke'
  const args = process.env.BMA_SMOKE_BUILD_ARGS ?? ''
  // the SQLite server as the documentation has it: a directory mounted read-only, named by variables
  const sqlite = SQLITE.enabled
    ? `-v ${SQLITE_DIR}:/sqlite:ro -e BMA_SQLITE_DIRECTORY=/sqlite -e BMA_SQLITE_AUTH=config -e BMA_SQLITE_SINGLE_USER=1 -e "BMA_SQLITE_LABEL=${sqliteServer.verbose}"`
    : ''
  const mssql = MSSQL.enabled
    ? Object.entries(mssqlServer)
        .map(([k, v]) => `-e "BMA__Servers__${MSSQL_INDEX}__${k}=${v}"`)
        .join(' ')
    : ''
  return [
    `docker build --network host ${args} -t ${image} ${repo}`,
    `{ docker rm -f ${SMOKE_CONTAINER} >/dev/null 2>&1 || true; }`,
    // host networking: the container reaches the test MySQL on 127.0.0.1 like the runner does
    `exec docker run --rm --name ${SMOKE_CONTAINER} --network host -e PMA_HOST=${db.host} -e PMA_PORT=${db.port} -e APACHE_PORT=${port} -e UPLOAD_LIMIT=64M ${sqlite} ${mssql} ${image}`,
  ].join(' && ')
}

export default defineConfig({
  testDir: '.',
  testMatch: ['**/*.smoke.ts'],
  outputDir: join(repo, '.data/smoke-results'),
  timeout: 60_000,
  workers: 1,
  reporter: 'list',
  globalTeardown: './global-teardown.ts',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    locale: 'en-US',
    trace: 'retain-on-failure',
    ...(existsSync(chromium) ? { launchOptions: { executablePath: chromium } } : {}),
  },
  webServer: {
    command: mode === 'docker' ? dockerCommand() : bundleCommand(),
    url: `http://127.0.0.1:${port}/api/meta/health`,
    reuseExistingServer: false,
    // the docker mode builds the image first
    timeout: mode === 'docker' ? 1_200_000 : 60_000,
    stdout: 'pipe',
  },
})
