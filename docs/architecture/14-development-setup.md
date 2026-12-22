# Development setup

## Prerequisites

- Node.js 22.5 or later (the container image and CI run Node 26) or Bun 1.2+, and pnpm 10 (`corepack enable`; Node 25 and later ship without corepack: `npm install -g corepack` first, or `npm install -g pnpm@10`).
- Docker (for MySQL/MariaDB, the reference phpMyAdmin, and parity tests).
- Git.

## First run

```bash
git clone <repo> bettermyadmin && cd bettermyadmin
pnpm install
docker compose -f docker/dev.compose.yml up -d          # mysql84 (:3306), mariadb11 (:3307), phpmyadmin-ref (:8081)
pnpm --filter @bettermyadmin/web dev                    # web on :5173 with HMR, proxies /api to :8080
BMA_HOST=127.0.0.1 pnpm --filter @bettermyadmin/server dev   # API on :8080
```

Open `http://localhost:5173` and log in with `root` / `root` (dev containers only). The reference phpMyAdmin (built from the commit in `docs/reference/reference-commit.txt`) is on `http://localhost:8081` for side-by-side comparison.

Without a config file the server uses phpMyAdmin's defaults plus environment overrides, generates `blowfish_secret` into `DataDir` (`~/.bettermyadmin`), and serves the built SPA from `apps/web/dist` when present.

Without Docker, the reference phpMyAdmin also runs from a checkout with `composer install --prefer-source && yarn install` and `php -S 127.0.0.1:8081 -t public` (PHP 8.3+ with `mysqli`).

## Dev config

`bettermyadmin.config.ts` (TypeScript for autocomplete over every directive):

```ts
import { defineConfig } from '@bettermyadmin/config'

export default defineConfig({
  blowfish_secret: 'dev-only-secret-change-me-32-bytes!!',
  Servers: [
    { host: 'mysql84', port: 3306, auth_type: 'cookie', verbose: 'MySQL 8.4 (dev)',
      controluser: 'pma', controlpass: 'pmapass', pmadb: 'phpmyadmin' },
    { host: 'mariadb11', port: 3306, auth_type: 'cookie', verbose: 'MariaDB 11 (dev)' },
  ],
  UploadDir: './.data/upload', SaveDir: './.data/save',
  DBG: { sql: true },         // enables the Console "Debug SQL" tab
})
```

Environment variables override: `BMA__Servers__1__host=127.0.0.1 pnpm dev`.

## Common tasks

| Task | Command |
|---|---|
| Typecheck everything | `pnpm typecheck` |
| Lint and format | `pnpm lint` / `pnpm format` |
| Unit + contract tests | `pnpm test` |
| Integration tests (MySQL on :3306, `BMA_TEST_*` env to override) | `pnpm test:int` |
| Golden parity tests (needs the reference phpMyAdmin, `BMA_PARITY_PMA_URL`) | `pnpm test:parity` |
| PostgreSQL suites on one major (`BMA_PG_VERSION`, default 17) / on several, one after another (`BMA_PG_TARGETS=15,19`) | `pnpm test:pg` / `pnpm test:pg:all` |
| Regenerate PHP-derived fixtures | `php packages/<pkg>/scripts/*.php` (each package README lists its scripts) |
| Build the SPA | `pnpm --filter @bettermyadmin/web build` |
| End-to-end tests (every Playwright suite in `tests/e2e`: shell, navigation, SQL editor/console, language; builds the SPA first; `PW_CHROMIUM` for a local Chromium) | `pnpm test:e2e` |
| End-to-end tests of the PostgreSQL pages (`tests/e2e/pg`; a PostgreSQL on `BMA_PG_PORT`, default 5419; no MySQL needed; builds the SPA first) | `pnpm test:e2e:pg` |
| SQLite engine tests (no server; see [SQLite](#sqlite)) | `pnpm test:sqlite` |
| End-to-end tests of the SQLite pages and access rules (`tests/e2e/sqlite`; no database server; builds the SPA first; see [SQLite](#sqlite)) | `pnpm test:e2e:sqlite` |
| End-to-end tests of the SQL Server pages (`tests/e2e/mssql`; a SQL Server on `BMA_MSSQL_PORT`, default 14322; no MySQL needed; builds the SPA first; see [SQL Server servers](#sql-server)) | `pnpm test:e2e:mssql` |
| Catalogue import / msgid check | `pnpm i18n:import`, `pnpm i18n:parity` |
| Run the server | `pnpm --filter @bettermyadmin/server start -- --config ./bettermyadmin.config.ts` |

Planned and not yet wired: `pnpm parity:report`, `pnpm docs:gen`, `pnpm storybook`, `pnpm build:binary`.

## Working on a feature

1. Open the feature doc section (e.g. `docs/features/04-table-level.md#operations-tab`). Read the Micro-behaviours checklist items you are implementing.
2. Find the mirrored phpMyAdmin source (cited in the doc). Keep the phpMyAdmin repo checked out next to this one (`../phpmyadmin`, pinned to the reference commit in `docs/reference/reference-commit.txt`) and read the actual code when the doc is ambiguous.
3. Server first: add/extend the Zod contract in `packages/contracts`, the builder in `packages/sql-gen` (with golden fixture), the route handler. Run `pnpm test:parity -- --grep "operations"`.
4. Client: feature folder component, route wiring, i18n msgids identical to phpMyAdmin's.
5. Add e2e tests whose titles are the checklist lines. Run `pnpm parity:report` to tick them.
6. PR template: link the checklist items, note any `allowed-diffs.yaml` additions with justification.

## Debugging tips

- Console → **Debug SQL** tab lists every statement the server ran for the last request with timing and the `label` from `conn.query`.
- `DEBUG=bma:*` enables verbose server logging (pino pretty in dev).
- Query devtools (TanStack) and Router devtools are mounted in dev builds (toggle with `Ctrl+Alt+Q` / `Ctrl+Alt+R`).
- `pnpm compare <url-path>` opens the same page in BetterMyAdmin and the reference phpMyAdmin side by side in the browser.
- To inspect what phpMyAdmin ran for an action: `docker compose exec mysql84 mysql -e "SELECT argument FROM mysql.general_log ORDER BY event_time DESC LIMIT 20"`.

## CI (`.github/workflows/ci.yml`, `nightly.yml`)

Runs on pushes to `main` and `claude/**`, on pull requests and by hand (`workflow_dispatch`). The `integration` matrix starts each database with `docker run` and the dev seeds (general log as a table, 1000 connections, binary log on MariaDB, pmadb `phpmyadmin` with control user pma/pmapass): a `services:` container takes neither server options nor the checkout's seeds. The `ui-parity` leg (in `ci.yml`) points `BMA_PARITY_PMA_URL` at the compose reference (`:8081`) so its global-setup uses that instead of starting a private reference, and copies the reference checkout + installs PHP/polib for the three files that do start a private instance (setup, auth types, i18n).

### CI tiers: per-push vs nightly <a id="ci-tiers"></a>

CI is split so the branch-blocking per-push run is **deterministic**, and the inherently flaky **live-reference** jobs run nightly:

- **Per-push (`ci.yml`, blocking):** `check`, `parity-gate`, `integration` ×4, `browser` (`e2e` ×2 + `ui-parity`), `upstream`. These are deterministic on a shared 2-core runner. **`parity-gate`** is the per-push parity guard: `pnpm parity:check` runs `tools/parity` against the saved `baseline.json` (mapped/covered items, map targets, exception ids, inventory freshness) with no database and no PHP, so it is stable every run.
- **PostgreSQL (`postgres` job):** per push on the oldest and newest supported major (15 and 19), nightly on all five. Each job starts `postgres<major>` from `docker/dev.compose.yml` and runs `pnpm test:pg` (the `pg` vitest project: `tests/pg`, the `pg_dump` oracles of `packages/pg-ddl` and `packages/pg-dump`, the server's API tests in `apps/server/test/pg`) and then `pnpm --filter @bettermyadmin/engine-postgresql test:pg` (the engine's ports and the shared conformance suite; it reads `BMA_PG_PORT`, set to `54<major>`). `pg_dump` and `psql` run inside the container. Nightly adds PostgreSQL's own regression database (`BMA_PG_REGRESSION=1`) and the PostGIS and PgBouncer profiles on 17.
- **SQL Server (`sqlserver` job):** per push on 2017 and 2022. Each job starts `mssql<version>` from `docker/dev.compose.yml` (Microsoft's images, `mcr.microsoft.com`), runs `pnpm --filter @bettermyadmin/engine-mssql test:mssql` and then `pnpm test:e2e:mssql`. See [SQL Server servers](#sql-server).
- **SQLite:** `pnpm test:sqlite` is a step of the `check` job, and the `sqlite` job runs `pnpm test:e2e:sqlite`; neither needs a container. See [SQLite](#sqlite).
- **Engine suites on MySQL and MariaDB:** the `integration` jobs of `mysql:8.4` and `mariadb:11.4` also run `pnpm --filter @bettermyadmin/engine-mysql test:db` (the engine's ports and the conformance suite) in databases named after `BMA_DB_PREFIX`.
- **Nightly (`nightly.yml`, `schedule` + `workflow_dispatch`):** the full golden **`parity`** matrix (mysql + mariadb) and the MariaDB **`ui-parity`** leg. These start a live reference phpMyAdmin and compare live output, which is inherently flaky on shared runners — transient Docker Hub pulls (handled with a retry + optional login), and dropped HTTP/DB sockets under 2-core concurrency that surface as async errors after a test. `retry: 2` (the `int`/`parity` vitest projects) and the socket guard (`apps/server/test/support/socket-guard.ts`, which swallows only lost-socket errors and rethrows the rest) reduce that, and a nightly re-run via `workflow_dispatch` absorbs what remains without blocking the branch. The `parity` matrix provisions PHP 8.3 (setup-php, mbstring/iconv for `export-kanji`'s goldens) and copies the reference checkout to the runner (`PMA_PATH`, `BMA_PARITY_PMA_ROOT`) so the suites that start their own phpMyAdmin (`pma-instance.ts`, `pma-shadow.ts`) run rather than skip on the `phpAvailable()` / `canStartShadow()` guard.

One known live-reference flake worth recording: under load the reference's HTTP connection can close mid-response, and Node's `fetch` (undici) then throws an internal `assert(!this.paused)` from `Parser.finish` on `endReadableNT` — an async error that escapes the test and crashes the vitest worker. It is a load artifact, not a product or harness bug (not swallowed by the socket guard, by design), and is the main reason live-reference parity is nightly.

### Code scanning <a id="code-scanning"></a>

CodeQL runs with GitHub's *default setup*, which the organisation enforces, on pushes to `main` and on pull requests. Default setup cannot leave paths out, so findings in test code (`tests/`, `test/` and `oracle/` directories, the test files beside the sources, `spikes/`) are dismissed in the alert as "Used in tests". A finding in shipped code is fixed in the code; one that cannot be (a format a protocol requires) is dismissed in the alert with the reason.
