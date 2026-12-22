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

### Code scanning (`codeql.yml`) <a id="code-scanning"></a>

CodeQL runs from `.github/workflows/codeql.yml` (advanced setup) on pushes to `main`, on pull requests, weekly and by hand, for `javascript-typescript` and `actions` with the default query suite and no build. `.github/codeql/codeql-config.yml` leaves out what is not shipped: `tests/`, every `test/` and `oracle/` directory, the test files beside the sources (`*.test.ts(x)`, `*.dbtest.ts`, `*.pgtest.ts`, the e2e specs) and `spikes/`. GitHub's CodeQL *default setup* must stay off in the repository's settings (Code security, Code scanning): while it is on, uploads from the workflow are rejected and the config file is ignored. A finding in shipped code is fixed in the code; one that cannot be (a format a protocol requires) is dismissed in the alert with the reason.

## Sharing one MySQL between worktrees (agents, CI jobs)

Several checkouts may run suites against the same server at once. These mechanisms keep them apart:

- **General log** (`mysql.general_log`, read by `tests/parity/lib/general-log.ts`): the dev compose servers create it as **MyISAM with an `event_time` index** (`docker/seed/00-general-log.sql`); on an existing server the first `GeneralLog.open()` that finds no other reader converts it. A read costs its time window, not the whole log (with the default CSV engine every `since()` scanned it: ~90 s at 887k rows).
- **Rotation**: `GeneralLog.open()` truncates the log when it holds more than 100k rows (`BMA_GENERAL_LOG_ROTATE_AT`) **and no suite holds a marker**. Every reader registers a holder file (pid) in `.data/general-log-holders/` of the main checkout (shared by all its worktrees; `BMA_LOG_HOLDERS_DIR` overrides), removed at close or process exit; files of dead processes are ignored. Registration and rotation run under the `general-log-holders.lock` mutex.
- **Fixtures**: UI parity accounts and databases carry a per-worktree suffix (`uip_pma_<run>`, `uip_db_<run>`, `uip_pmadb_<run>`, `uip_ie_<run>`; `tests/ui-parity/lib/env.ts`, `BMA_UIP_RUN`) and are dropped by its global-teardown. Parity suites keep their fixed fixtures (`m1meta_*`, `m3srv_*`, `f03_*` …) but take a server-wide `GET_LOCK('bma_parity:<suite>')` for the whole file (`tests/parity/lib/suite-lock.ts`; the server-* suites share one group), so the same suite started from two worktrees runs one after the other (`BMA_PARITY_LOCK_WAIT`, default 30 min). Integration files do the same with `GET_LOCK('bma_int:<file>')` (`apps/server/test/support/int-suite-lock.ts`, `BMA_INT_LOCK_WAIT`): no two int files share a fixture name, so only the same file waits. The browser suites hold one lock per run (`bma_browser:e2e`, `bma_browser:ui-parity`; `tests/e2e/suite-lock.ts`). Within a run, the int and parity projects execute one file at a time (`poolOptions.forks.singleFork`; vitest ignores `fileParallelism` per project), and UI parity's workers each have their own suffix (`<run>` = `<checkout>w<worker>`).

## The dev replica (Server › Replication, logging variables of the monitor)

`tests/parity/server-replication.parity.test.ts` and the logging-variable cases of `server-monitor` need a live replica and a reference phpMyAdmin whose only server it is; they skip themselves without them.

- Compose: `mysql84-replica` (:3308, server-id 2, no binary log) replicates `mysql84` from its position at creation time as `bma_repl` (`docker/seed/02-replication-user.sql`, `docker/seed/replica/10-replica.sh`). It applies only the `f06r_repl` database and skips every error (`--replica-skip-errors=all`): the other suites' statements on the shared primary are parsed by the replica before its database filter applies and would otherwise stop the SQL thread. `phpmyadmin-ref-replica` (:8083, `PMA_REPLICA=1`: no configuration storage, `AllowArbitraryServer` on) is the reference for it.
- Without Docker for the reference (a local checkout on :8081): start the replica container with host networking (`--network host … --port=3308 --report-host=127.0.0.1 --replicate-do-db=f06r_repl --replica-skip-errors=all --skip-log-bin`, `REPLICA_SOURCE_HOST=127.0.0.1`) and the second reference instance with `docker/pma-ref/local-replica.sh` (a symlink copy of the checkout with its own `config.inc.php`, so the :8081 instance is untouched).
- Overrides: `BMA_PARITY_REPLICA_HOST` / `_PORT` (the replica's MySQL), `BMA_PARITY_REPLICA_PMA_URL`, `BMA_PARITY_REPLICA_SOURCE_HOST` / `_PORT` (the primary as the reference and the replica reach it, entered in phpMyAdmin's "Change or reconfigure primary server"; with compose networking `mysql84` / `mariadb11` and 3306, as CI sets them) and `BMA_PARITY_REPLICA_SOURCE_HOST_OURS` / `_PORT_OURS` (the same server as our app reaches it, default the target's `BMA_TEST_HOST` / `BMA_TEST_PORT`; the statements are compared with phpMyAdmin's host and port mapped to ours).
- The suites never change replication or logging variables on the shared primary: every START/STOP/RESET/CHANGE and SET GLOBAL runs on the replica, which the suite points back at the primary (`restoreReplica`) when it ends.

## MariaDB reference (`BMA_PARITY_TARGET=mariadb`) <a id="mariadb"></a>

Every parity suite also runs against MariaDB: `BMA_PARITY_TARGET=mariadb pnpm test:parity` (CI: the `mariadb` entry of the `parity` matrix). The int suite does too, with `BMA_TEST_PORT=3307 pnpm test:int`; `pnpm test:mariadb` runs both, one after the other (they share the server, and the parity suites compare server variables that the int suite's writes move). `tests/parity/lib/target.ts`, the first setup file of the parity project, only fills the variables the suites already read when they are unset:

| | `mysql` (default) | `mariadb` |
|---|---|---|
| server (`BMA_TEST_PORT`) | mysql84 :3306 | mariadb11 (MariaDB 11.4, binary log on) :3307 |
| reference (`BMA_PARITY_PMA_URL`) | :8081 | :8084 (`phpmyadmin-ref-mariadb`, its own pmadb `phpmyadmin` with control user pma/pmapass from `docker/seed/pmadb.sql`) |
| replica (`BMA_PARITY_REPLICA_PORT` / `_PMA_URL`) | mysql84-replica :3308 / :8083 | mariadb11-replica :3309 / :8085 (`docker/seed/replica/10-replica-mariadb.sh`: CHANGE MASTER TO without GTID) |
| translated reference | :8082 | none (the i18n suite skips itself) |
| Japanese (Kanji export, `export-kanji`) | :8081 if it serves `lang=ja`, else :8082 (`PMA_I18N_URL`, built with `PMA_LOCALE_STUBS=ja`), else a shadow of the local checkout with an empty `ja` catalog (`startPmaShadow(port, {}, { locales: ['ja'] })`, `tests/parity/lib/pma-shadow.ts`; the shared checkout stays English-only) | none (skips itself) |

Our app is pointed at the same server (server 1 of `testConfig`). The suite locks (`GET_LOCK`), the general-log holders and the per-run fixture names work per server, so a MySQL and a MariaDB run can go on at the same time. Suites with MySQL-only fixtures pick them by vendor (`TARGET` from `tests/parity/lib/target.ts`, or the server version); MariaDB-only behaviour of phpMyAdmin is registered as Q entries in [parity-exceptions.md](../reference/parity-exceptions.md).

First triage (all 37 suites pass on both targets): the differences were MySQL-only fixtures, made vendor-aware — `SRID 0` columns, `binlog.000001`, the Progress column of MariaDB's process list, the server's wording of syntax and unknown-column errors, `SET PASSWORD` for one's own account and `mysql_native_password` still available on MariaDB, the replica's `Slave_*` status columns, `CHANGE MASTER TO` / `SHOW BINLOG STATUS` / `SQL_SLAVE_SKIP_COUNTER`, ARCHIVE as a plugin (`docker/seed/03-mariadb-plugins.sql`) — and fixture state that only a fresh pmadb showed (the recent-tables writes depend on what `pma__recent` already holds; ties of the size and row sorts). `tests/parity/mariadb-objects.parity.test.ts` covers MariaDB-only objects (system-versioned tables, sequences).

Second triage (parity and int, both targets green): no product difference; MySQL-only fixtures again. The privileges and security-lows suites post `caching_sha2_password` / `sha256_password`, which MariaDB does not load, so on MariaDB they post `mysql_native_password` and assert phpMyAdmin's MariaDB statements (`SET old_passwords`, `CREATE USER … VIA … USING <hash>`, requirements and limits inside the `GRANT`, `SET PASSWORD FOR … = PASSWORD()`). MariaDB keeps the grant tables in Aria, whose row order follows the slots dropped accounts freed, so that suite compacts them (`OPTIMIZE TABLE`) after its drops: Copy user reads `mysql.db` unordered in both tools. The import suite normalises the server's answer to a server-side `LOAD DATA INFILE` of the uploaded file, which depends on whether the path exists in the server's container (#13 for phpMyAdmin's `/tmp/phpXXXX`, #1290 for ours). The int suite reads the vendor once (`apps/server/test/support/vendor.ts`: `int(11)`, the default utf8mb4 collation, no `performance_schema`) and asserts phpMyAdmin's MariaDB behaviour where it differs: the password form offers only Native MySQL authentication and runs `SET password = PASSWORD()`, `int(10) unsigned` gets the integer range, MariaDB's lowercase `on update current_timestamp()` gives no attribute, navigation column defaults come quoted from `COLUMN_DEFAULT`, the MariaDB knowledge base links, 55 advisor rules. Only the SQL tab's `INNODB_TRX` rollback probe is skipped there (MariaDB evaluates `@@foreign_key_checks` as 0 in it on any session).

Locally without Docker for phpMyAdmin: start the containers with host networking (`docker run --network host mariadb:11.4 --port=3307 --server-id=11 --log-bin=mariadb-bin --general-log=1 --log-output=TABLE` with the three seeds; the replica with `--port=3309 --replicate-do-db=f06r_repl --slave-skip-errors=all` and `REPLICA_SOURCE_HOST=127.0.0.1 REPLICA_SOURCE_PORT=3307`) and the references with `docker/pma-ref/local-instance.sh /home/user/ref/pma-mariadb 8084 3307 pmadb` and `… /home/user/ref/pma-mariadb-replica 8085 3309 replica`.

## PostgreSQL servers (`tests/pg`) <a id="postgresql"></a>

`docker/dev.compose.yml` has one service per supported major, the official image with the dev roles and settings. Start only the ones you need: `docker compose -f docker/dev.compose.yml up -d --wait postgres17`.

Services and ports: `postgres15` 5415, `postgres16` 5416, `postgres17` 5417, `postgres18` 5418, `postgres19` 5419. Every server has the same four roles:

| Role | Password | What it is |
|---|---|---|
| `postgres` | `postgres` | superuser |
| `bma_test` | `bma_test` | no superuser, `CREATEDB`: the ordinary tier |
| `bma_managed` | `bma_managed` | no superuser, `CREATEDB`, `CREATEROLE`, member of `pg_monitor`: the administrator of a managed service |
| `bma_plain` | `bma_plain` | no attribute |

The roles come from `docker/seed/pg/10-roles.sql` (run once, when the data directory is created). Every server preloads `pg_stat_statements` (the extension is created in `postgres` and `template1`), allows prepared transactions and 200 connections, and runs with `fsync=off` and 64 MB of shared buffers: test servers, not for data you want to keep. Two optional profiles: `--profile postgis` (PostGIS 3.5 on PostgreSQL 17, port 5420) and `--profile pgbouncer` (PgBouncer in transaction mode in front of `postgres17`, port 6432). `POSTGRES_IMAGE`, `POSTGIS_IMAGE` and `PGBOUNCER_IMAGE` replace the image name without its tag, for a registry mirror (`POSTGRES_IMAGE=mirror.gcr.io/library/postgres`).

`pnpm test:pg` runs the `pg` vitest project against one major:

| Variable | Default | |
|---|---|---|
| `BMA_PG_VERSION` | `17` | the major; decides the default port and container |
| `BMA_PG_PORT` | 5400 + major | the published port |
| `BMA_PG_HOST` | `127.0.0.1` | |
| `BMA_PG_CONTAINER` | `docker-postgres<major>-1` | where `pg_dump` and `psql` run (`docker exec`), so the client programs are the server's own version and nothing is installed on the host |
| `BMA_PG_TARGETS` | all five | read by `pnpm test:pg:all` only: the majors to run one after another |
| `BMA_PG_REGRESSION` | unset | `1` also builds and checks PostgreSQL's `regression` database (see doc 11) |
| `BMA_PG_SOURCE_MIRROR` | `https://ftp.postgresql.org/pub/source` | where the source archive for the `regression` database comes from |

A test file creates its databases with `createDatabase` / `createFromTemplate` (`tests/pg/support/database.ts`) and drops them in `afterAll`. Names carry the process id, so several checkouts can share a server. The fixture templates (`bma_tpl_<fixture>_<hash of its SQL>`) are built once per server under an advisory lock and stay; a changed fixture gets a new template, and the old one can be dropped by hand. A run on one major takes about 5 s once the templates exist (about 10 s the first time). CI (`postgres` job in `ci.yml`, one major a leg) starts the service with compose and runs `pnpm test:pg`; the nightly `postgres` job adds `BMA_PG_REGRESSION=1` and starts the two profiles.

## SQL Server servers (`pnpm test:mssql`) <a id="sql-server"></a>

`docker/dev.compose.yml` has one service per tested release under the profile `mssql`, Microsoft's image as the Developer edition (the image's licence terms are accepted by the service definition: read them before you start one). Start the ones you need: `docker compose -f docker/dev.compose.yml --profile mssql up -d --wait mssql2022`. Each takes about 2 GB of memory; on a small machine run two at a time.

Services and ports: `mssql2017` 14317, `mssql2019` 14319, `mssql2022` 14322, `mssql2025` 14325. The login is `sa` with the password in the compose file, a development password for servers that hold nothing. The services start SQL Server Agent (`MSSQL_AGENT_ENABLED=true`; the image has it off), so the jobs tests run jobs; a server started without it still passes them, with the jobs that need a running Agent skipped and the "Agent is not running" message tested instead. A container already running keeps its setting until it is recreated (`docker compose … up -d --force-recreate mssql2022`).

`pnpm test:mssql` runs `packages/engine-mssql/test/db` against one server:

| Variable | Default | |
|---|---|---|
| `BMA_MSSQL_PORT` | `14322` | the published port |
| `BMA_MSSQL_HOST` | `127.0.0.1` | |
| `BMA_MSSQL_USER`, `BMA_MSSQL_PASSWORD` | `sa` and the compose password | a sysadmin login: the tests create and drop databases |
| `BMA_MSSQL_CONTAINER` | unset | the server's container: with it the batch splitter is also checked against the `sqlcmd` inside it (`docker exec`) |

`pnpm test:e2e:mssql` runs the browser suite (`tests/e2e/mssql/*.msspec.ts`, `tests/e2e/mssql/playwright.config.ts`) against one server: it builds the SPA, starts the server on `BMA_E2E_MSSQL_PORT` (default 8161) with `tests/e2e/mssql/bma-mssql.config.ts` (the server on `BMA_MSSQL_HOST`/`BMA_MSSQL_PORT`, its self-signed certificate trusted) and logs in as `BMA_MSSQL_USER`/`BMA_MSSQL_PASSWORD`. It covers login, the tree, structure, definitions, browsing and editing (`pages.msspec.ts`), the query page with its batches, messages and several results (`console.msspec.ts`) the edit grid's row versions and identity values (`grid.msspec.ts`), and the administration pages with server privileges, DENY, database users and Agent jobs (`admin.msspec.ts`). Run it once per version, one run at a time: `BMA_MSSQL_PORT=14317 pnpm test:e2e:mssql` for 2017. The specs create databases `bmas_e2e_<port>_<pid>` and `bmac_e2e_<what>_<pid>` and drop them.

CI (`sqlserver` job in `ci.yml`) runs both suites on 2017 and 2022, with the images from `mcr.microsoft.com`.

Every test file works in a database of its own, named with the process id, and drops it. The recorded sqlcmd batches of `packages/mssql-sql` are refreshed with `pnpm --filter @bettermyadmin/mssql-sql sqlcmd:record`. See [SQL Server engine notes](18-multi-engine.md#sql-server-engine-notes).

## SQLite (`pnpm test:sqlite`) <a id="sqlite"></a>

The SQLite engine uses Node's own `node:sqlite`, so there is nothing to install or start: Node 22.20 or later is enough (the SQLite is the one inside Node; `node -p process.versions.sqlite` prints its version). `pnpm test:sqlite` runs `packages/engine-sqlite/test/db/*.dbtest.ts`; every test file creates its databases in a temporary directory of its own and removes it. The tests of symbolic links and FIFOs are skipped where the platform has none.

`pnpm test:e2e:sqlite` runs the browser suite (`tests/e2e/sqlite/*.sqspec.ts`, `tests/e2e/sqlite/playwright.config.ts`): it builds the SPA and starts the server on `BMA_E2E_SQLITE_PORT` (default 8171) with `tests/e2e/sqlite/bma-sqlite.config.ts`, which has `make-fixture.mjs` write the files afresh under the system's temporary directory (`bma-e2e-sqlite-<port>`). Server 1 is a `config` login for one person (`single_user`); server 2 a `signon` server whose `SignonSession` cookie the specs write themselves, with the e-mail address and groups of the person they play. `pages.sqspec.ts` covers the tree, browsing, structure, definitions, the Info page, browse-only views and virtual tables and read-only files; `access.sqspec.ts` the configurations refused at startup, the hidden entry, a reader of a writable file, a group's write grant, a request without a person, and the paths, links and `ATTACH` outside the rules. It can run beside the other suites.

The `sqlite3` command-line shell is optional. With one on the `PATH` (or named by `BMA_SQLITE3`), the definitions test compares what the engine reads with `.schema`, and `pnpm --filter @bettermyadmin/sqlite-sql cli:record` refreshes the recorded corpus the statement splitter is compared with (`packages/sqlite-sql/test/fixtures/cli-complete.json`); without one those comparisons are skipped and the recorded corpus is used. See [SQLite engine notes](18-multi-engine.md#sqlite-engine-notes).

The browser tests of the SQLite query page and edit grid need no server either: `pnpm --filter @bettermyadmin/web build`, then `pnpm exec playwright test -c tests/e2e/sqlite/playwright.console.config.ts`. Each spec writes its database files into the directory the test server offers and removes them; another process writing to the same file is how a locked database and a row changed by someone else are made. `BMA_E2E_SQLITE_PORT` changes the port (8173).

## Directory for generated/runtime data

`.data/` (git-ignored): PostgreSQL source archives for the `regression` database (`.data/pg-src/`, about 23 MB a version), SQLite session store, local metadata fallback, upload/save dirs, generated secret in non-dev runs.

## Smoke test

`pnpm test:smoke` builds, starts the production server from a scratch directory with a configuration
file, logs in to MySQL (`BMA_TEST_HOST`/`BMA_TEST_PORT`, root/root) and browses a table;
`pnpm test:smoke:docker` does the same with the Docker image configured by `BMA_*`/`PMA_*` variables
only (`BMA_SMOKE_BUILD_ARGS` adds `docker build` arguments).

## Releasing

Bump the version in the `package.json` files, add its section to [CHANGELOG.md](../../CHANGELOG.md),
and push a `vX.Y.Z` tag, or run the [release](../../.github/workflows/release.yml) workflow by hand
on the release commit: it runs the checks, publishes the Docker image to GHCR (`:X.Y.Z` and
`:latest`) and creates the tag and the GitHub release from the changelog section.

Building the image behind a TLS-intercepting proxy:
`docker build --secret id=ca,src=/path/to/ca.pem -t bettermyadmin .`.
