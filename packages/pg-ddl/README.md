# @bettermyadmin/pg-ddl

The SQL that recreates what a PostgreSQL database holds, written from the system catalogs. For
PostgreSQL 15 to 19.

```ts
import { snapshot, script, objectScript } from '@bettermyadmin/pg-ddl'

const model = await snapshot(conn)                        // the whole database
const model = await snapshot(conn, { schemas: ['app'] })  // some schemas
const sql = script(model, { owner: false, privileges: false })

// the "SQL" of one table, view, materialized view, foreign table or sequence
const sql = await objectScript(conn, { schema: 'app', name: 'orders' })
```

`conn` is anything with `query(text, values?)` that returns rows as arrays of the server's text
(`DdlConnection`); the package has no driver of its own. The connection must be idle: the snapshot
runs in one `REPEATABLE READ READ ONLY` transaction, with an empty `search_path` so that every name
the server prints is schema-qualified.

## Two steps

1. `snapshot` reads the catalogs into a typed model (`src/model.ts`) in a few dozen round trips,
   whatever the size of the database. What the server can print itself is kept as its text
   (`pg_get_viewdef`, `pg_get_indexdef`, `pg_get_constraintdef`, `pg_get_functiondef`,
   `pg_get_triggerdef`, `pg_get_ruledef`, `pg_get_statisticsobjdef`, `pg_get_expr`). Objects that
   belong to an extension are left to `CREATE EXTENSION`.
2. `script` writes the model. It is pure: the same model and options give the same text, and two
   databases with the same contents give the same text (nothing is ordered by OID).

## Options

| option | default | |
| --- | --- | --- |
| `owner` | `true` | `ALTER … OWNER TO` |
| `privileges` | `true` | `GRANT`, `REVOKE`, `ALTER DEFAULT PRIVILEGES`, changed privileges on built-in objects |
| `comments` | `true` | `COMMENT ON` |
| `ifNotExists` | `false` | `IF NOT EXISTS` / `OR REPLACE` where the statement has it |
| `drop` | `false` | `DROP … IF EXISTS` for everything first, last created first; default privileges are taken back first |

With `drop`, nothing is dropped with `CASCADE` except the members of two loops PostgreSQL cannot
undo step by step: a base type with its input and output functions, and a view with a function of
its own row type.

`scriptWithReport` also returns the warnings (dependency loops that could not be broken).

## Order

Statements are ordered by what `pg_depend` records, and among the objects that could come next by
kind, then by name. On top of that:

- a sequence a column owns is created before the table and handed over afterwards (`OWNED BY`);
- primary keys, unique and exclusion constraints, foreign keys, and constraints that are not
  validated are added with `ALTER TABLE` after the tables;
- a partition is created as a table of its own and attached; its indexes are attached to the
  partitioned ones after both exist; what needs a partitioned index waits until it is complete;
- a table whose columns are not in the order `INHERITS` would give is created on its own and made a
  child with `ALTER TABLE … INHERIT`;
- loops are broken where PostgreSQL allows it: a base type is declared before its input and output
  functions; a table is created without the defaults or CHECK constraints that call a function of
  its own row type, and gets them afterwards; a view is first created as a placeholder with the same
  columns and then replaced.

## What is written

Schemas, extensions, collations, types (enum, composite, domain, range, base, shell), functions,
procedures, aggregates, procedural languages, operators, operator classes and families, access
methods, casts, transforms, conversions, text search parsers, templates, dictionaries and
configurations, sequences, tables (unlogged, partitioned, partitions, inheritance, typed, foreign),
columns (collation, default, identity, generated stored and virtual, storage, compression,
statistics target, options, privileges), constraints (primary key, unique, exclusion, foreign key,
check, named and unvalidated not-null on 18+), indexes, views, materialized views, rules, triggers
(with their enabled state, also where a partition differs from its parent), event triggers, row
level security and policies, extended statistics, foreign data wrappers, servers, user mappings,
publications, default privileges, comments, owners and privileges.

## What is not

- Subscriptions: the connection string holds credentials, and creating one starts replication. They
  are listed at the end of the script as comments, as is anything else in `Snapshot.skipped`.
- Roles, tablespaces and other things that belong to the cluster, large objects, security labels,
  and the data.
- `objectScript` covers relations. In a database with default privileges, a relation created by the
  script gets those on top of what the script grants, as any new relation does.
- A relation that is part of a dependency loop cannot be dropped and recreated on its own.

## Tests

`pnpm test` runs the pure tests in `test/`. The oracle tests in `oracle/` need a PostgreSQL
container of `docker/dev.compose.yml` and run with `pnpm test:pg` (`BMA_PG_VERSION` picks the major):

- the script of a database is loaded into an empty one with `psql -v ON_ERROR_STOP=1`, and
  `pg_dump --schema-only` of both must be the same text, without and with owners and privileges;
- the script of the copy must be the script of the original, byte for byte;
- each relation's own script, run after the relation is dropped, must bring back what
  `pg_dump -t` showed before.

The fixtures are the kitchen-sink and Pagila databases of `tests/pg`, `oracle/fixtures/corner-cases.sql`,
and with `BMA_PG_REGRESSION=1` the database PostgreSQL's own regression suite leaves behind.
