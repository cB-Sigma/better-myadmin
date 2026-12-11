# @bettermyadmin/pg-dump

PostgreSQL logical export and import.

- `dump(conn, options)` writes a database (or some schemas, or some tables) as an SQL script that
  `psql -v ON_ERROR_STOP=1` loads: the schema from `@bettermyadmin/pg-ddl`, the rows through the
  COPY sub-protocol.
- `load(conn, source, options)` runs such a script, and pg_dump's plain format, without psql.
- `exportData(conn, source, format)` writes one table or one query as CSV or as COPY text.

Everything streams: a dump is an async iterator of text, a load reads an iterator of text or bytes,
and neither holds a table's rows in memory.

PostgreSQL 15 to 19. Own code under GPL-2.0-only; the drivers are `pg` and `pg-copy-streams` (MIT).

## Connections

All three work on a `DumpConnection`: `query(text, values?)` with rows as arrays of the server's
text (what pg-ddl reads through), `copyOut(sql)` and `copyIn(sql)`. `pgConnection(client)` makes one
from a node-postgres `Client` or `PoolClient`, whatever type parsers it was created with:

```ts
import pg from 'pg'
import { dump, load, pgConnection } from '@bettermyadmin/pg-dump'

const client = new pg.Client(config)
await client.connect()
const conn = pgConnection(client)
```

The connection is used for one thing at a time and must not be inside a transaction when a dump
starts.

## dump(conn, options): AsyncGenerator<string>

```ts
for await (const chunk of dump(conn, { owner: false })) out.write(chunk)
// or: Readable.from(dump(conn)).pipe(response)
// or, for something small: await dumpToString(conn, options)
```

The script, in order:

1. the session settings pg_dump starts with (`SET statement_timeout = 0`, `client_encoding`,
   `standard_conforming_strings`, an empty `search_path`, `check_function_bodies = false`,
   `row_security = off`; every name in the script is schema-qualified)
2. with `drop`: `DROP … IF EXISTS` for everything, last created first
3. **Schema**: schemas, extensions, types, functions, sequences, tables with their defaults, CHECK
   and NOT NULL constraints, views; materialized views are created `WITH NO DATA`
4. **Data**: per table, a `COPY … FROM stdin` block holding exactly what the server sent for
   `COPY … TO STDOUT`, or INSERT statements; then `SELECT pg_catalog.setval(…)` for every sequence
5. **Keys, indexes, constraints and triggers**: primary keys, unique and exclusion constraints,
   indexes, foreign keys, statistics objects, rules, triggers, policies, publications, default
   privileges; then `REFRESH MATERIALIZED VIEW` for the populated ones, each after those it reads;
   then event triggers

pg-ddl writes one script per snapshot and knows no sections, so the snapshot is divided here
(`src/sections.ts`) and each part scripted on its own. An object that needs a key to exist (a view
that groups by a primary key) is moved after the keys together with whatever needs it; a table that
ends up there has its rows loaded after that section.

### Options

| option | default | |
| --- | --- | --- |
| `content` | `'all'` | `'schema'`: no rows (the schema as pg-ddl scripts it, materialized views `WITH DATA` when populated). `'data'`: rows, sequence values and refreshes only, for a schema that exists |
| `schemas` | all | only these schemas |
| `tables` | all | only these relations, each with its keys, indexes, constraints, triggers, rules, policies and owned sequences; not what they need beyond that (as `pg_dump -t`) |
| `excludeTableData` | none | tables that are created but whose rows are left out |
| `owner`, `privileges`, `comments` | `true` | `ALTER … OWNER TO`, `GRANT`/`REVOKE`, `COMMENT ON` |
| `drop` | `false` | start with `DROP … IF EXISTS` |
| `ifNotExists` | `false` | `CREATE … IF NOT EXISTS` where the statement has it |
| `transaction` | `false` | wrap the script in `BEGIN` / `COMMIT` |
| `data` | `'copy'` | `'insert'`: INSERT statements |
| `insert.rowsPerInsert` | `1` | rows per statement |
| `insert.columnNames` | `false` | `INSERT INTO t (a, b) VALUES …` |
| `insert.onConflictDoNothing` | `false` | append `ON CONFLICT DO NOTHING` |
| `where` | none | per table, a condition its rows must satisfy (names must be schema-qualified: the dump reads with an empty `search_path`) |
| `disableTriggers` | `false` | with `content: 'data'`: `ALTER TABLE … DISABLE TRIGGER ALL` (and `DISABLE RULE`) for every table before the rows, and back to the state each trigger and rule had afterwards. Needs a superuser on load. Use it when triggers must not fire again, or when tables reference each other |
| `truncate` | `false` | with `content: 'data'`: one `TRUNCATE` of all the tables first |
| `onProgress` | | `{ table, rows, totalRows, tablesDone, tablesTotal }` after every piece of data |
| `signal` | | an `AbortSignal`; the iterator throws its reason |

### Rows

- Which columns: every column except generated ones. An identity column is written with its value;
  where one is `GENERATED ALWAYS`, INSERT statements carry `OVERRIDING SYSTEM VALUE` (COPY needs
  nothing). Without `columnNames` a generated column's place holds `DEFAULT`.
- Which tables: ordinary tables, each with its own rows only (`COPY t TO`, or `SELECT … FROM ONLY
  t` under a row filter). A partitioned table's rows are written with its partitions, a child's
  with the child. Foreign tables have none.
- INSERT statements are made from the same COPY text, so they need no more memory and hold the
  same values. Integers and plain decimals are written bare, `true`/`false` for booleans, and
  everything else as the server's text in quotes, which the column's input function reads. A
  negative float is quoted too: bare `-0` is the integer zero and would lose its sign.
- Table order: by schema and name in a full dump (foreign keys come after the rows). In a data-only
  dump, a table after the tables its foreign keys point to; tables that reference each other are
  named in a `-- Note:` line and load only with `disableTriggers` or deferrable constraints.

### What is read, and when

One `REPEATABLE READ READ ONLY` transaction covers the catalog snapshot and every table, so the
script is the database at one moment; tables are locked `ACCESS SHARE` up front so none can be
dropped or rewritten meanwhile. Inside it the session prints values in the one form any session
reads back (`DateStyle = ISO`, `IntervalStyle = postgres`, `extra_float_digits = 3`, `bytea_output
= hex`) and reads heaps in physical order (`synchronize_seqscans = off`), which makes the dump of a
restored copy the same text as the dump it was restored from.

If the iterator is abandoned or cancelled while a table is being read, the COPY is still under way
on the connection: close it rather than reuse it.

## load(conn, source, options): Promise<LoadResult>

`source` is a string, a `Uint8Array`, or a (sync or async) iterable of either, for example a file's
read stream. The text must be UTF-8.

```ts
import { createReadStream } from 'node:fs'
const result = await load(conn, createReadStream('dump.sql'), {
  onProgress: ({ bytes, statements, rows, errors }) => {},
})
```

The script is cut with `@bettermyadmin/pg-sql`'s `splitScript` as it arrives. Each statement goes
through the simple query protocol on its own. After `COPY … FROM stdin;` the following lines go
through COPY IN as they are read, up to the line that holds only `\.`, so a block of any size takes
constant memory. Backslash commands:

- `\restrict`, `\unrestrict` (pg_dump since August 2025), `\echo`, `\qecho`, `\warn`, `\timing`,
  `\pset`, `\set ON_ERROR_STOP …`: ignored
- `\connect`, `\c`: the load ends (`connect: 'reject'`, the default), or carries on in the same
  database (`connect: 'ignore'`, for `pg_dump --create` output loaded into a database made for it)
- `\g` and `\;` end a statement like a semicolon
- anything else (`\i`, `\copy`, `\gset`, …) is an error, or skipped with `otherCommands: 'ignore'`
- `COPY … TO STDOUT` is an error: there is nowhere to send the rows

| option | default | |
| --- | --- | --- |
| `onError` | `'stop'` | `'stop'`: reject with a `LoadError` (`issue`: message, SQLSTATE, position, line, the start of the statement; `progress`). `'continue'`: collect the errors in `result.issues` and run the rest, as psql does without `ON_ERROR_STOP`; the data of a refused COPY is skipped |
| `singleTransaction` | `false` | `BEGIN` before, `COMMIT` after, `ROLLBACK` on an error or a cancel; implies `onError: 'stop'`. A script with its own `BEGIN`/`COMMIT` ends the transaction early, as with `psql -1` |
| `connect` | `'reject'` | see above |
| `otherCommands` | `'error'` | see above |
| `maxErrors` | `1000` | how many issues are kept; `result.errors` counts them all |
| `onProgress` | | `{ bytes, statements, rows, errors }` after every statement and piece of COPY data |
| `signal` | | an `AbortSignal`, checked between statements and inside COPY data: a COPY under way is failed (CopyFail), and `load` rejects with the signal's reason. The connection stays usable |

`LoadResult` is `{ bytes, statements, rows, errors, issues }`: bytes of script read, statements run
(COPY statements included), data lines sent through COPY.

## exportData(conn, source, format): AsyncIterable<Uint8Array>

```ts
exportData(conn, { table: { schema: 'app', name: 'orders' }, columns: ['id', 'total'], where: 'total > 100' })
exportData(conn, { query: 'SELECT …' }, { format: 'csv', delimiter: ';', nullString: 'NULL', forceQuote: true })
```

The server writes the file (`COPY (…) TO STDOUT WITH (…)`); the bytes are passed on as they come.
`format`: `'csv'` (default, with a header line) or `'text'`; `header`, `delimiter`, `nullString`,
`quote`, `escape`, `forceQuote`, `encoding`. `exportStatement` returns the COPY statement alone.

## dumpGlobals(conn, options): Promise<GlobalsResult>

```ts
const { script, warnings } = await dumpGlobals(conn)
await dumpGlobals(conn, { tablespaces: false, passwords: false, only: (name) => name.startsWith('app_') })
```

What belongs to the server and not to one database, as `pg_dumpall --globals-only` writes it: every
role (`CREATE ROLE`, then `ALTER ROLE … WITH` every attribute, connection limit, password hash and
expiry), role settings, memberships (with `ADMIN`, `INHERIT`, `SET` and `GRANTED BY`, in an order in
which each grantor already holds the ADMIN option), privileges on configuration parameters, and
tablespaces with owner, location, options, privileges and comment. Roles and tablespaces named
`pg_…` are the server's own and are left out.

Options: `roles`, `tablespaces`, `passwords`, `comments`, `privileges` (all default true) and `only`,
a filter on role and tablespace names. Password hashes are in pg_authid, which only a superuser can
read: any other role gets the script without them and a line in `warnings`. Everything is read in
one read-only transaction. The script creates every role it lists, the bootstrap superuser
included, as pg_dumpall's does; loading it where a role exists fails on that line.

`oracle/globals.pg.test.ts` compares the statements with pg_dumpall's for the same roles and
tablespaces, loads the script under other names through psql and compares what pg_dumpall then
prints, on every supported major.

## Guarantees, and how they are checked

`oracle/*.pg.test.ts` (the `pg` vitest project) runs against the server's own tools on PostgreSQL
15, 16, 17, 18 and 19. Two databases count as the same when `pg_dump` prints the same text for both
(schema, owners, privileges, rows, sequence positions) and every table has the same row count and
the same md5 over its rows as text. For the kitchen-sink fixture, Pagila with its data, pg-ddl's
corner cases, and a generated database with a column and an array column of every built-in type
(the edge values of `tests/pg/fixtures/type-samples.ts`, NULLs) plus names and text that need every
kind of quoting:

- our dump loaded by psql into an empty database gives the same database, and the dump of that
  database is the same text, byte for byte; as COPY blocks, as INSERT statements, and as multi-row
  INSERT statements with column names
- our dump loaded by `load` gives the same database, in all three forms
- the server's `pg_dump`, `pg_dump --inserts` and `pg_dump --column-inserts --rows-per-insert=100`
  output loaded by `load` gives the same database as psql loading the same script
- a schema-only dump followed by a data-only dump (COPY through psql, then INSERT with `truncate`
  through `load`) gives the same database
- the options: `drop`, `transaction`, owners and privileges off, `schemas`, `tables`, `where`,
  `excludeTableData`, `onConflictDoNothing`, one snapshot under concurrent writes, progress and
  cancel; for `load`: pieces of any size, stop and continue with line numbers, one transaction,
  `\connect`, cancel inside a COPY

## Not covered

- Large objects, and the rows of an extension's configuration tables.
- Database-level settings, settings a role has in one database (`ALTER ROLE … IN DATABASE`) and
  security labels on roles and tablespaces; a dump of some `tables` does not include what they need.
- Whatever pg-ddl leaves out of its script is named at the end in `-- Not included:` lines.
- `load` reads UTF-8 only, has no psql variables (`:name`) and no `\if`; a script in another
  `client_encoding` must be converted first.
- A statement is held in memory until its semicolon arrives; only COPY data streams. A single
  multi-megabyte INSERT is re-scanned as its pieces come in.
- INSERT statements of a data-only dump fire rules and triggers unless `disableTriggers` is set.
