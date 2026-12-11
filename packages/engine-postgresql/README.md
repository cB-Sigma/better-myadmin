# @bettermyadmin/engine-postgresql

The PostgreSQL engine: the mandatory core of the engine boundary
([docs/architecture/18-multi-engine.md](../../docs/architecture/18-multi-engine.md)) over
[node-postgres](https://node-postgres.com/) (`pg`, MIT). PostgreSQL 15 to 19.

| Entry point | For | Contains |
|---|---|---|
| `@bettermyadmin/engine-postgresql` | the server | `createPostgresqlEngine()`: connector, catalogue, data port, type catalogue, capabilities |
| `@bettermyadmin/engine-postgresql/descriptor` | the web app | the descriptor, static capabilities, identifier quoting; no driver, no Node API |

The optional feature ports (DDL, accounts, activity, settings, status, maintenance, explain, dump,
replication) are not written yet: `engine.feature(key)` is `null` for each, and the capability keys
that belong to them stay off (`deriveCapabilities` switches them on per port).

## What to know before changing it

- **Values are text.** Every type parser is the identity, rows are arrays, `bytea` becomes a binary
  cell. No value passes through a JavaScript number or `Date`. Each connection sets `bytea_output`,
  `IntervalStyle`, `extra_float_digits` and the output half of `DateStyle` (`SESSION_SETUP` in
  `src/server/session.ts`); `search_path`, the time zone and everything else are the role's own.
- **One connection, one database.** Pools are keyed by login and database. The server scope uses
  the maintenance database (`maintenance_db`, then `template1`). A schema scope puts the schema
  first in `search_path` for that session only.
- **Catalogue queries are this package's own**, written from the PostgreSQL manual: `pg_catalog`
  relations and functions are schema-qualified and operators get operands of exactly the catalogue's
  types, so they mean the same whatever the `search_path` holds. Version differences go through
  `since(identity, major(n))` in `src/server/version.ts`.
- **Edits are parameters.** A value is a text parameter cast to the column's type
  (`$1::"schema"."type"`), so the server's input function reads it. Functions of the insert form
  come from a fixed list (`VALUE_FUNCTIONS`). A change set runs in one transaction; an update or
  delete that does not affect exactly one row rolls everything back.
- **Record identity** (`src/server/identity.ts`): the primary key, else the smallest unique index
  over NOT NULL columns, else the row's place (`tableoid`, `ctid`) with a digest of the row as it
  was read. Views and foreign tables without a key have none.
- `src/quote.ts` is a private stand-in for the quoting helpers of `packages/pg-sql` and is replaced
  by them.

## Tests

`pnpm test` (repository root) runs the unit tests in `test/*.test.ts`.

The integration tests in `test/pg/*.pgtest.ts` need a PostgreSQL server they may create databases
and roles on, and are run once per major:

```sh
docker run -d --name pg19 -e POSTGRES_PASSWORD=postgres -p 5519:5432 postgres:19
BMA_PG_PORT=5519 pnpm --filter @bettermyadmin/engine-postgresql test:pg
```

`BMA_PG_HOST`, `BMA_PG_PORT`, `BMA_PG_USER` and `BMA_PG_PASSWORD` say where the server is (default
`127.0.0.1:5432`, `postgres` / `postgres`). `BMA_PG_TLS_PORT` adds the TLS and password-method tests
against a second server (see `test/pg/tls.pgtest.ts`).
