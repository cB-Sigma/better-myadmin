# 22. The configuration store of servers that are not MySQL

phpMyAdmin keeps what a person saves (bookmarks, the query history, preferences, the second factor of a login) and what people share about a database (the central list of columns, the transformations of columns, tracking) in the *configuration storage*: tables in a MySQL database (`pmadb`), read and written over a second MySQL connection, the control link. A PostgreSQL, SQL Server or SQLite server has neither. This document says where BetterMyAdmin keeps the same things for those servers, why there, and what each feature does and does not do.

For a MySQL server nothing changes: the configuration storage, the local fallback store and the session are chosen per feature exactly as before (`packages/metadata/src/metadata.ts`).

## The decision

**One store: BetterMyAdmin's own, the local metadata store in `DataDir` (`local-metadata.sqlite`).** Nothing is created in the database server. Without a `DataDir` (the directive is empty) there is no store: what is a person's lives in their session and ends with it, and the shared features are not offered.

The alternatives were weighed against what the store has to do: work for a login that may create nothing, be per person and per server, and survive a restart.

| Where | For | Against |
|---|---|---|
| **The local store** (chosen) | Works for every login, whatever it may do in the database: nothing is created there, no privilege is needed, nothing shows up in a dump or in `\dt`. One implementation for every engine, including SQLite, where "a schema in the server" would mean writing into the user's own file. It already exists, is already the fallback of MySQL servers without `pmadb`, and already keeps designer pages, recent and favourite objects for the neutral pages (`routes/engine-marks.ts`, `engine-designer.ts`). It survives restarts; in the container image `DataDir` is a volume. | It is the application's, not the database's: another BetterMyAdmin installation pointed at the same server does not see it, and several application processes must share the directory (a shared volume) to share it. Shared data needs its own access rule, because the database's privileges do not guard it (below). |
| A schema in the database server (a `pmadb` for PostgreSQL) | Travels with the database; shared by every installation. | Needs the right to create a schema and tables, or an administrator who prepares them and a privileged control role whose password sits in the configuration: the very set-up that makes `pmadb` the most skipped step of a phpMyAdmin installation. On PostgreSQL it would be per database (a connection is to one database), so a person's preferences would have to live in one "home" database every login can reach. Per engine: three sets of DDL, three upgrade paths, and for SQLite nowhere sensible at all. A login that can write to the tables can read everyone's second-factor secrets unless row security is set up as well. |
| The session store (SQLite or Redis) | Shared by all processes when it is Redis. | A session ends; nothing in it is per person beyond a login. Redis as a durable store of tracking logs is a different product decision (persistence settings, eviction). |
| Both, with the server's schema preferred when present | The best of both. | Two code paths to test for every feature and every engine, and a migration between them, for a benefit nobody has asked for yet. |

The choice does not close the second row. `LocalSharedStore` and the per-user drivers are behind interfaces the routes call (`packages/metadata`); a driver that keeps the same rows in a schema of the server can be added per engine later without touching the pages. It would need an engine port for its DDL, which is why it is not done "inside" an engine now: the rule that an engine has no workarounds also means the store does not reach into one.

**Deployments with several application processes** share the store by sharing `DataDir`. SQLite in WAL mode serves several processes on one host; across hosts the directory must be a volume that supports SQLite's locking, or one process must own it. This is the limit of the decision and is stated in the user documentation.

## Keys: per person, per server

| Kept | Key | Who reads and writes it |
|---|---|---|
| Bookmarks | (server index, login name), plus the database of the bookmark. A *shared* bookmark has no owner, as in phpMyAdmin, and is listed for every login of that server. | The person; a shared one everyone of the server (phpMyAdmin lets anyone who sees a shared bookmark delete it, and so does this). |
| Query history | (server index, login name) | The person. |
| Preferences, with the second factor in their `2fa` key | (server index, login name) | The person. |
| Central columns | (server index, database) | Every login that can open the database. |
| Transformations | (server index, database, container) | Read: every login for which the catalog describes the container. Set: a login that may alter it; on an engine without a form to alter it, a login that may write its records. |
| Tracking versions and log | (server index, database, container) | Every login that may read the container's records (`features` has `browse`). |

*Login name* is the name the person signed in with: a role on PostgreSQL, a login on SQL Server, and on SQLite, which has no accounts, the name the sign-on or the configuration gave the person (the same name the file access rules decide by). *Container* is the JSON list of the names below the database (`["public","orders"]`, or `["main","items"]`), so engines with and without a schema level share one column.

*Server index* is the position in `$cfg['Servers']`, as for every other per-server datum of the application. Reordering the servers of a configuration moves what was kept for them; the same holds for phpMyAdmin's `pma__userconfig` when two entries point one `pmadb`. A stable server id would be a change across the application and is not part of this work.

### Access to what is shared

The database server does not know these rows, so its privileges do not guard them. The routes do:

- A route below `databases/:db` opens a session in that database first (`withEngine`): a login that cannot connect to it gets the server's refusal and nothing of the store.
- A route below a container asks the catalog to describe it; an object the login cannot see is `404`.
- Tracking additionally requires that the login may read the records, because the log holds the values that were written. Without it: `403`, and the Tracking tab is not sent.

Central columns and transformations are metadata about names and types, which the catalog shows to those logins anyway. Setting a transformation needs the right to alter the table (`features` has `alter`) where the engine has a form to alter it (PostgreSQL), and the right to write its records where it has none (SQLite, SQL Server): what a column shows and what it accepts is part of its definition, and an input transformation can refuse other people's edits. Its pattern is run by the application's process, as on a MySQL server (`phpRegex`); only those people can supply one. What a transformation *does* is run in the reader's browser on a value the reader was already sent, and its HTML passes the same sanitiser as on MySQL (`SafeHtml`, profile `transformation`).

## What each feature does

### Bookmarks

The routes of `routes/user-store.ts` (`GET/POST bookmarks`, `bookmarks/:id`, `bookmarks/:id/delete`, the console's two) serve every engine; they were MySQL-page routes only because of where they were mounted. Running a bookmark is the one part that is an engine's: on a MySQL server `bookmarks/:id/run` puts it through the SQL-box pipeline, on any other the page asks `POST bookmarks/:id/resolve` for the statement with its variables filled in (`Bookmark::applyVariables`) and runs it through its own `execute`. The query page shows phpMyAdmin's two cards: "Bookmark this SQL query" and "Bookmarked SQL query" with Submit, View only and Delete.

### Query history

`execute` takes `history: true` from the query page; a script that ran without an error is added to the person's history (`History::setHistory`), each statement as the engine's language redacts it (`QueryLanguagePort.redact`: no password of a `CREATE ROLE … PASSWORD` is kept). As in phpMyAdmin it is kept beyond the session only with `$cfg['QueryHistoryDB']`, at most `QueryHistoryMax` entries. The page then lists it ("History kept on the server") next to the history its browser keeps, which stays as it was.

### Preferences and two-factor authentication

`MetaRequest` knows whether a server has a configuration storage (`hasConfigStorage`: only the MySQL pages have one). Without one, no control link is opened and the relation parameters are empty, so every feature falls to the local store or the session by the rules that already existed. `resolveServer` now applies the person's preferences on every engine, and the preferences routes are mounted before the MySQL-pages guard.

The second factor is a key of the preferences, so it follows them: configured under Settings, asked by `POST /api/auth/login` (`twoFactorRequired`) before anything of the server is reachable, for PostgreSQL as for MySQL. As in phpMyAdmin it cannot be configured where preferences end with the session (no `DataDir`).

### Central columns

`GET/POST databases/:db/central-columns`, `…/update`, `…/delete`, and `POST <container>/central-columns` (`add` or `remove` the named columns of a table, taken from the catalog's description). A column is its name, the type as the engine writes it, nullable, default expression, collation and a free "extra". The list is a reference, as in phpMyAdmin; the table designer of the neutral pages does not yet offer "pick from central columns" (deferred, below).

### Transformations

`GET/POST <container>/transformations`. The plugins are phpMyAdmin's, moved to a package no engine owns (`packages/transformations`; `mysql-types` re-exports them) because the engine boundary forbids neutral code from importing a MySQL package.

- **Display**: the grid of the neutral pages asks once per container and renders a transformed cell through the same functions as the MySQL grid. A boolean is handed over as `1`/`0`, bytes as bytes. Offered: Hex, the SQL, JSON and XML formatters, Bool2Text, Binary to IP, Date format, Formatted, Image link, Link, Long to IPv4, Pre/Append, Substring.
- **Input**: applied by the server to the values of an insert or update before the change set reaches the engine (`withInputTransformations`), for the preview as well. Offered: IPv4/IPv6 to long, Regex validation (a value that does not match fails the request with phpMyAdmin's message). Link is listed as in phpMyAdmin and stores the value as typed.
- **Not offered** on these servers: External (runs a program on the application's host), the upload plugins, IP to binary (writes a MySQL hex literal), the CodeMirror editors of the MySQL insert form, and the four that link to the server's *wrapper* of one cell (Image inline for JPEG and PNG, Image link, Download). The wrapper is a route that streams one cell by a signed `WHERE`; its neutral counterpart (by record token) is not built.

Stored for a column name: a transformation of a column that was dropped or renamed is not shown and is pruned the next time one is saved for that table.

### Tracking

**What it is.** phpMyAdmin's tracking, not an audit of the database: the application records the statements *it* runs against a table that has an active version. Nothing is installed in the database (no trigger, no event trigger, no extension), so it needs no privilege and works on every engine; that is also its limit.

A *version* keeps the table as it was when the version was created (columns, indexes, and the statements that recreate it where the engine writes definitions) and a log of statements, each with the time, the login, whether it changed structure or data, and its bound values where it had any. A version records structure, data or both; the newest version of a table is the one that records, and it can be stopped and started.

**What is recorded.** Three places run statements a person asked for, and each tells tracking in its own way (`apps/server/src/engines/tracking.ts`):

| Where | How the table is known |
|---|---|
| The grid, the insert form, any change set of the data port | The container of the request. Every engine. |
| The query page | `QueryLanguagePort.changes(statement, session)`: the engine's language says which containers a statement would change, asked before the statement runs (a dropped table can still be named then) and only when something of the database is tracked. |
| The object forms (`ddl` port: create, alter, drop, the designer) | The statements of the plan, read by the same `changes`. |

**Limits, all of them.**

- What other clients run (psql, an application, another tool) is not seen. For that, use the server's own means: `pgaudit` or `log_statement` on PostgreSQL, SQL Server Audit or Change Tracking, a trigger.
- A statement is recorded when it ran without an error. If it ran in a transaction that is rolled back later (the query page keeps a session), it stays in the log. phpMyAdmin has the same property.
- `changes` reads the statement's own text. It names the target of `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `TRUNCATE`, `COPY … FROM`, of `CREATE/ALTER/DROP` of a table, view, materialized view or foreign table, of index and trigger statements and of `COMMENT ON`. It does not see what a function, a procedure, a trigger, a rule or a `DO` block changes, nor `SELECT … INTO`, nor rows another table loses by `ON DELETE CASCADE`.
- Imports, the compare-and-apply page and maintenance commands are not recorded.
- A renamed table is a new name to the store: its versions stay under the old one. The database's Tracking page lists every name that has a version, including tables that are gone.
- No version is created by itself (phpMyAdmin's `tracking_version_auto_create`), and `DROP TABLE`/`DROP VIEW` are not prefixed to the snapshot (`tracking_add_drop_*`).
- **SQL Server and SQLite**: their query languages do not implement `changes` yet, so only the grid and the insert form are recorded there; the Tracking page says so (`EngineTrackingPage.console` is false).

## Engine interface

One addition, optional, in `packages/engine-api` (revision table of [doc 18](18-multi-engine.md#interface-revisions)):

```ts
interface StatementChange { container: ObjectRef; effect: 'structure' | 'data'; operation: string }
interface QueryLanguagePort {
  /** The containers one statement would change; asked before it runs. Empty rather than an error. */
  changes?(statement: string, s: Session): Promise<StatementChange[]>
}
```

PostgreSQL implements it (`packages/pg-sql/src/changes.ts` reads the statement; `engine-postgresql` resolves names through `to_regclass`, so the search path, quoted names and an index's table are the server's answer, not a guess). The conformance suite checks it where a target declares samples (`native.changing`). Nothing else of the store touches an engine: the routes call the catalog, the data port and the language port every neutral page already uses.

## Per engine

| | PostgreSQL | SQL Server | SQLite | MySQL family |
|---|---|---|---|---|
| Bookmarks, preferences, kept query history | local store | local store | local store | configuration storage, else local store, else session (unchanged) |
| Two-factor authentication | yes | yes | yes (the person the sign-on names) | unchanged |
| Central columns | yes | yes | yes | configuration storage (unchanged) |
| Transformations, display and input | yes | yes | yes | configuration storage (unchanged) |
| Tracking: grid and insert form | yes | yes | yes | phpMyAdmin's tracker (unchanged) |
| Tracking: query page and object forms | yes | no (`changes` not implemented) | no (`changes` not implemented) | phpMyAdmin's tracker |

PostgreSQL and SQLite are covered by tests at every layer. SQL Server uses the same engine-neutral routes and nothing of an engine, but was not run in this work.

## Deferred

- `changes` for SQL Server (`tsql`) and SQLite (`sqlite-sql`).
- The wrapper-based transformations (images, download) for the neutral pages.
- "Pick from central columns" in the table designer of the neutral pages, and the central list's "make consistent" action.
- A driver that keeps the store in a schema of the database server, for installations that want it to travel with the database.
- Tracking: automatic versions, export of a report as a file, and following a rename.
