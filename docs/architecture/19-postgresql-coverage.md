# PostgreSQL coverage against pgAdmin

What pgAdmin 4 offers for PostgreSQL, object by object and tool by tool, and where each item stands in BetterMyAdmin: built, planned in a phase of the [multi-engine design](18-multi-engine.md#phases), or not planned. The purpose is that no PostgreSQL capability is forgotten; the gap list at the end is the input for the feature documents of phases 3 to 5.

This file lives under `docs/architecture/` because `docs/features/NN-*.md` is the phpMyAdmin parity ledger read by `pnpm parity:check`. It has no checklist items.

**Status (1.4.0).** PostgreSQL support is stable: besides the objects and tools below, the phpMyAdmin pages a MySQL server has work on a PostgreSQL server (the shell, the grid with foreign-key links, bookmarks, preferences, history, central columns, transformations, tracking, two-factor, copy table and database, Zoom search, Find and Replace, normalization, the monitor and advisor, the export and import formats, the agent API). What a PostgreSQL server still lacks is listed in the user documentation, `docs-site/postgresql.rst` (*Status and known limitations*).

## Sources and limits

- pgAdmin: the inventory of node modules, dialog fields, tools and dashboard panels read from pgAdmin 4 master on 2026-12-11 (version 9.20, released 2026-12-10), and its documentation pages (`*_dialog.rst`, `query_tool.rst`, `editgrid.rst`, `schema_diff.rst`, `erd_tool.rst`, `backup_and_restore.rst`, `dashboard` and others). pgAdmin is read for *what* it offers. No code, SQL template or text of it is used ([borrowing and licences](18-multi-engine.md#borrowing-and-licences)).
- BetterMyAdmin: the code at the commit this file was written on. `packages/engine-postgresql` (connector, sessions, catalog, type catalogue, data port, SQL language, sign-on provisioning), `packages/pg-ddl` (definitions), `packages/pg-sql` (lexer and splitter). Since then the server wiring (`apps/server/src/routes/engine*.ts`), the web pages for browsing, SQL, objects, administration and transfer, `packages/pg-dump`, `packages/pg-alter` (the change planner) and the administration ports were built and merged; the tables below were brought up to date with that work (forms, administration pages, export and import, Explain, Compare, replication, jobs). A cell that still says *none* or names a phase is not built (*API*: an engine port with a route under `/api/servers/:s/engine`, no page yet).
- **Unverified** marks a statement that was not checked against a primary source. In particular: which nodes show pgAdmin's Dependencies, Dependents and Statistics tabs was not enumerated node by node (pgAdmin shows them for most objects that `pg_depend` and the statistics views know); the Grant Wizard's and Search Objects' exact type lists were not extracted; PostgreSQL 19 details beyond what the test servers showed are from memory of the development cycle.

## Reading the tables

| Column | Meaning |
|---|---|
| pgAdmin | **B** browse in the tree, **P** properties dialog, **C** create, **A** alter, **D** drop, **S** SQL of the object (reverse-engineered) and SQL preview of a change. Every dialog has the SQL preview, so S is not repeated where C or A is given. |
| Tree | The object is a node of `Catalog.children` in `engine-postgresql`. *built*: in the package today. |
| Read | Its properties are read (`Catalog.describe` or a list query). |
| DDL | `pg-ddl` writes its definition (in a database or schema script; *object* where `objectScript` also writes it alone). Verified by oracle O1 (the script restores to the same `pg_dump --schema-only`) on PostgreSQL 15 to 19. |
| Edit | The create and alter user interface with SQL preview: the Designer forms and the administration pages, built since this file was first written; where nothing exists, the cell says so. |
| Phase | The phase of doc 18 that owns the item, or **not planned** with the reason. Items that had no owner when this file was written are listed in [gaps assigned to phases](#gaps-assigned-to-phases). |

## Objects

### Server level

| Object | pgAdmin | Tree | Read | DDL | Edit | Phase |
|---|---|---|---|---|---|---|
| Server (connection) | B P C A D; groups, colours, SSH tunnel, post-connection SQL, tags, shared servers | from `Servers[i]` | built (version, flavour, capabilities) | n/a | configuration file and setup, as for MySQL | 3 |
| Server group | B C A D | no | no | n/a | no | not planned: the server selector is a flat list, as in phpMyAdmin |
| Database | B P C A D; encoding, template, tablespace, strategy, locale provider and ICU rules, connection limit, parameters, default privileges, security labels | built | built (list; owner, encoding, size: partly); `ddl` port and API: create (template, encoding, locale and provider, tablespace, connection limit), rename, owner, comment, drop (FORCE) | no (`CREATE DATABASE` is cluster-level) | form: create, rename, change (owner, comment, connection limit), drop; tested in the browser | built |
| Login / group role | B P C A D; attributes, validity, connection limit, membership with ADMIN / INHERIT / SET, per-role parameters, security labels; Reassign / Drop Owned | no | `accounts` port and API: list, create, alter, drop, membership with ADMIN / INHERIT / SET, per-role parameters, privileges, default privileges, Reassign / Drop Owned; passwords sent as SCRAM verifiers | no (cluster-level) | User accounts page: list, create, the role page (membership, settings, password, name), drop with Reassign / Drop Owned | built |
| Tablespace | B P C A D; location, options, ACL | no | no | no | none; `pg-dump` `dumpGlobals` writes them (owner, location, options, privileges, comment), and the server-level Export page offers that script | 5 |
| Replica node | B, read-only (WAL details, replication slot) | no | no | n/a | n/a | 5 with publications and subscriptions; read-only view is in the `replication` port in progress |
| Replication slot | dashboard only | no | no | n/a | none | 5 (create and drop a slot) |
| pgAgent job, step, schedule | B P C A D (needs the pgAgent schema) | no | no | no | none | not planned: an external agent. See [scheduled jobs](#beyond-pgadmin) |
| pg_timetable chain | B P C A D (needs pg_timetable) | no | no | no | none | not planned, same reason |
| Resource group, directory, PGD nodes | EDB Advanced Server only | no | no | no | none | not planned: forks are not targeted ([decision 10](18-multi-engine.md#open-decisions)) |

### Database level

| Object | pgAdmin | Tree | Read | DDL | Edit | Phase |
|---|---|---|---|---|---|---|
| Schema | B P C A D; owner, ACL, default privileges, security labels | built (system schemas behind `show_system_schemas`) | built | yes | form: create, rename, drop (with its contents on request); default privileges on the Privileges page | built |
| Catalog (system schema) and catalog objects | B, read-only | built, hidden by default | built | no (never dumped) | n/a | 3 |
| Extension | B P C A D; schema, version, cascade | no | `ddl` port and API: list, create (schema, version, cascade), update, move, drop; what depends on it listed | yes (`CREATE EXTENSION`; member objects left to it) | Extensions page: available and installed, dependencies, install, drop (update and move through the API) | built |
| Cast | B P C D | no | object kind (API): list, properties | yes | definition and drop (cascade) through the `ddl` API; no create or alter form | 5: the page |
| Event trigger | B P C A D; enable state | no | object kind (API): list, properties | yes | create, alter (enable state, rename, owner), drop through the `ddl` API | 5: the page |
| Foreign data wrapper | B P C A D | no | object kind (API): list, properties, options | yes | create, alter (options added, set and dropped one by one; rename, owner, comment) and drop through the `ddl` API, planned by `pg-alter`; option values that look like secrets are masked in properties, definitions, previews, the statement log and errors; in the tree under *More objects* of its database, with the list page (edit, dependencies, drop) | built |
| Foreign server | B P C A D | no | object kind (API): list, properties, options | yes | create, alter (options added, set and dropped one by one; rename, owner, comment) and drop through the `ddl` API, planned by `pg-alter`; option values that look like secrets are masked in properties, definitions, previews, the statement log and errors | 5: the page |
| User mapping | B P C A D | no | object kind (API): list, properties, options (addressed `role@server`) | yes (options without secrets: **unverified** how passwords in options are handled) | create, alter (options added, set and dropped one by one) and drop through the `ddl` API, planned by `pg-alter`; option values that look like secrets are masked in properties, definitions, previews, the statement log and errors | 5: the page |
| Language | B P C A D | no | object kind (API): list, properties | yes | definition and drop (cascade) through the `ddl` API; no create or alter form | 5: the page |
| Publication | B P C A D; tables with column lists and row filters, schemas, operations, via partition root, generated columns | no | `replication` port; object kind (API): list, properties | yes | create, alter (add, set, drop tables; publish operations; owner, rename), drop through `replication/actions`, from the Replication page (a form, the statements, a confirmation); also listed under *More objects* | built |
| Subscription | B P C A D; connection, slot, streaming, two-phase, origin, failover | no | `replication` port (state, lag) | listed as comments only (the connection string holds credentials, and creating one starts replication) | create, enable, disable, refresh publication, alter, drop (optionally keeping the slot) through `replication/actions`; the connection string is masked in previews and the log; the actions are on the Replication page | built |
| Large object | none (no node) | no | no | no | none | 4, in the dump: see [beyond pgAdmin](#beyond-pgadmin) |
| Access method | none (no node) | no | no | yes | none | not planned as a page; visible through its extension |
| Conversion, transform | none (no node) | no | no | yes | none | not planned as pages |
| EDB job scheduler, packages, synonyms | EDB only | no | no | no | none | not planned (forks) |

### Schema level

| Object | pgAdmin | Tree | Read | DDL | Edit | Phase |
|---|---|---|---|---|---|---|
| Table | B P C A D S; see [table parts](#table-level) | built | built | yes, object | form with preview (Designer forms); drop lists dependents, CASCADE a choice | built |
| View | B P C A D S; security barrier, security invoker, check option | built | built (columns; definition through `pg-ddl`) | yes, object | form with preview (Designer forms); drop lists dependents, CASCADE a choice | built |
| Materialized view | B P C A D S; with data, tablespace, access method, storage parameters; refresh (concurrently) | built | built | yes, object | form with preview (Designer forms); drop lists dependents, CASCADE a choice | built |
| Sequence | B P C A D S; current value, owned by, unlogged | built | built; `ddl` port and API: properties, create, alter (type, increment, bounds, cycle, cache, restart, owned by, owner, schema, name), drop | yes, object | form with preview (Designer forms) (properties) | built |
| Foreign table | B P C A D S; columns, constraints, options, inheritance | built | built | yes, object | object kind `foreign-table` (API): create, alter (columns, table and column options), drop; a change of server is refused (drop and create) | 3 read; edit 5 |
| Function | B P C A D S; arguments, language, volatility, strictness, security definer, leakproof, parallel, cost, rows, support function, configuration parameters, depends on extensions | built | name and signature | yes (`pg_get_functiondef`) | form with preview (Designer forms) from the definition; Execute form writes the call for the SQL page | built |
| Procedure | as function | built | name and signature | yes | as function | built |
| Trigger function | B P C A D S (a separate node in pgAdmin) | as function | as function | yes | as function | built |
| Aggregate | B P C D S | no | object kind (API): list, properties | yes | definition and drop (cascade) through the `ddl` API; no create or alter form | 5: the page |
| Type: enum | B P C A D S; add and rename labels | built (`type`) | type catalogue (labels) | yes | one type form (enum, domain, composite, range); enum tested in the browser | built |
| Type: composite | B P C A D S; members | built | type catalogue (members) | yes | one type form (enum, domain, composite, range); enum tested in the browser | built |
| Type: range, multirange | B P C A D S; subtype, operator class, collation, canonical and diff functions, multirange name | built | type catalogue | yes (range; the multirange comes with it) | one type form (enum, domain, composite, range); enum tested in the browser | built |
| Type: base (external), shell | B P C A D S | built | type catalogue | yes | none | not planned as an edit page: needs C functions; shown read-only |
| Domain | B P C A D S; base type, default, not null, collation | built (as `type`) | type catalogue (base type) | yes | one type form (enum, domain, composite, range); enum tested in the browser | built |
| Domain constraint | B P C A D; not valid | no | no | yes (in the domain) | none | 4 |
| Collation | B P C A D S; provider, locale, deterministic, rules, version | no | object kind (API): list, properties | yes | definition and drop (cascade) through the `ddl` API; no create or alter form; in the tree under *More objects* of its schema, with the list page | 5: forms |
| Operator | B P C D S | no | object kind (API): list, properties | yes | definition and drop (cascade) through the `ddl` API; no create or alter form | not planned as a page: read-only list at most |
| Operator class, operator family | none (no node) | no | object kind (API): list, properties (two kinds) | yes | definition and drop (cascade) through the `ddl` API; no create or alter form | not planned as pages |
| FTS configuration | B P C A D S; parser, token mappings | no | object kind (API): list, properties | yes | definition and drop (cascade) through the `ddl` API; no create or alter form | 5: the page |
| FTS dictionary | B P C A D S | no | object kind (API): list, properties | yes | definition and drop (cascade) through the `ddl` API; no create or alter form | 5: the page |
| FTS parser, FTS template | B P C A D S | no | object kind (API): list, properties (two kinds) | yes | definition and drop (cascade) through the `ddl` API; no create or alter form | not planned as pages: need C functions; read-only with FTS configurations |
| Extended statistics | B P C A D S; kinds, expressions, target, computed values | no | object kind (API): list, properties | yes | definition and drop (cascade) through the `ddl` API; no create or alter form | 5: forms and the page |

### Table level

| Object | pgAdmin | Tree | Read | DDL | Edit | Phase |
|---|---|---|---|---|---|---|
| Column | B P C A D; type with length and precision, collation, default, not null (named, not valid, no inherit on 18), identity, generated (stored, virtual on 18), storage, compression, statistics target, per-column options, column privileges, PostGIS geometry type and SRID | built | built | yes | form with preview (Designer forms) | built |
| Primary key | B P C A D; include, deferrable, tablespace, fill factor, WITHOUT OVERLAPS (18) | under indexes, badge | built | yes | form with preview (Designer forms) | built |
| Unique constraint | as primary key, plus NULLS NOT DISTINCT | under indexes, badge | built | yes | form with preview (Designer forms) | built |
| Foreign key | B P C A D; match type, actions, deferrable, not valid, NOT ENFORCED and PERIOD (18), auto-created covering index | no | built (relations of the description) | yes | form with preview (Designer forms) | built |
| Check constraint | B P C A D; no inherit, not valid, NOT ENFORCED (18) | no | built | yes | form with preview (Designer forms) | built |
| Exclusion constraint | B P C A D; access method, operators, predicate, include, deferrable | no | **unverified** whether `describe` lists it | yes | none | 4 (phase 4 names "constraints"; exclusion needs its own form) |
| Index | B P C A D S; access method, columns and expressions with operator class, order, nulls, collation, include, predicate, unique, nulls not distinct, concurrent build, cluster, storage parameters, tablespace | built | built | yes | form with preview (Designer forms) | built |
| Trigger | B P C A D S; row or statement, timing, events, columns, WHEN, transition tables, constraint triggers, enable state (also replica, always) | built (disabled badge) | name and state | yes | form with preview (Designer forms) | built |
| Compound trigger | EDB only | no | no | no | none | not planned (forks) |
| Rule | B P C A D S; event, instead, condition, commands, enable state | no | no | yes | form with preview (Designer forms) | built |
| Row-level security policy | B P C A D S; command, roles, USING, WITH CHECK, permissive or restrictive; table switches ENABLE and FORCE | no | no | yes | form with preview (Designer forms) | built |
| Partitions | B P C A D; range, list, hash; keys and expressions; attach, detach (concurrently), default partition; sub-partitions | built (children of the partitioned table, badges) | built (`partitioned` / `partition`) | yes (created and attached) | key shown, cannot be changed; no partition management | 5 |
| Inheritance | table dialog: inherits from; inherited columns and constraints marked | no | **unverified** | yes | none | 4 |
| Table storage and options | fill factor, TOAST target, parallel workers, autovacuum settings for table and TOAST, access method, tablespace, unlogged, replica identity, of type | no | native bag: partly (**unverified** which options) | yes | none | 4 (belongs to Operations in phase 4) |
| Table privileges, column privileges | every dialog's Security tab; Grant Wizard | no | no | yes (ACLs, default privileges) | Privileges page of database, schema and table; grants on many objects | built (column privileges on the page: **unverified**) |
| Security labels | every dialog's Security tab | no | no | no | none | not planned until requested: needs a label provider (SELinux, `anon`) |
| Comments | every dialog | n/a | built for relations and columns | yes | none | 3 read, 4 edit |
| Dependencies and dependents | tabs on most nodes | n/a | no (`pg-ddl` reads `pg_depend` for ordering only) | n/a | n/a | 5 |
| Object statistics | Statistics tab on server, database, table, index, sequence, function and others | n/a | counts and sizes: partly | n/a | n/a | 4 (`status` port); per-object statistics 5 |

## Tools

| pgAdmin tool | What it does | BetterMyAdmin page | Backed by | State | Phase |
|---|---|---|---|---|---|
| Query Tool: editor | Highlighting, autocompletion, several statements, run selection or statement at cursor | SQL page and console (existing) | `sqlLanguage` (`query.sql`, `query.multi`); `Catalog.completion` | built: SQL page with highlighting, completion, several statements, errors marked in the editor | built |
| Query Tool: data output | Paged results, several result sets, copy (also as Markdown), download CSV, JSON, XML, bytea as hex | results grid (existing) | `Session.execute`, `ResultItem`, `Cell` | built: paged, ordered by the server, row count, copy, CSV and JSON | built |
| Query Tool: editing a result | Editable when all columns come from one table and its key is present | results grid | `sqlLanguage.editableSource`, `DataPort.apply` (`edit.rows`) | built: a result from one table with a key is edited in place | built |
| Query Tool: transactions | Auto-commit and auto-rollback switches, commit and rollback buttons, transaction status | console (new controls) | `query.session`, `query.transactionStatus`, `transactions` | built: a tab keeps its session; state shown, Commit and Rollback | built |
| Query Tool: cancel | Cancel the running query | console (existing) | `connector.cancel` (`query.cancel`) | built | 3 |
| Query Tool: messages and notices | NOTICE, RAISE output, row counts | console (existing message area) | `ResultItem` messages | built | 3 |
| Query Tool: notifications | LISTEN / NOTIFY panel | console (new panel) | none: needs an event item on a sticky session | not started | 5 |
| Query Tool: EXPLAIN | Graphical plan, analysis table, statistics; options ANALYZE, BUFFERS, COSTS, TIMING, SETTINGS, WAL, SUMMARY | Explain view (existing page, new plan view) | `explain` (`query.explain`, `query.explain.visual`) | built: plan tree with estimates against actuals (ANALYZE), raw output, from the SQL page | built |
| Query Tool: history | Per user and database, kept across sessions | console history (existing) | engine-neutral store | built: kept in the browser per server and database | built |
| Query Tool: macros | Stored statements on keys, `$SELECTION$` | bookmarks (existing) | stored metadata, local store ([decision 7](18-multi-engine.md#open-decisions)) | not started: bookmarks are not available on PostgreSQL | 4 |
| Query Tool: scratch pad | Free text beside the editor | none | none | not started | not planned: the console keeps drafts |
| Query Tool: graph visualiser | Line, bar, pie charts of a result | chart view of results (existing) | client only | exists for MySQL | 3 |
| Query Tool: geometry viewer | PostGIS values on a map | GIS visualisation (existing) | type catalogue (`geometry`, `geography` as a spatial representation), capability `types.spatial`, feature port `spatial` | built for results and Browse: values of the page drawn as SVG or on OpenStreetMap; other reference systems transformed to EPSG:4326 for display only; curves approximated; TIN and polyhedral surfaces not drawn; GeoJSON export of tables and results ([PostGIS](18-multi-engine.md#postgis)) | 5 |
| Query Tool: server-side cursor | Fetch in pages inside a transaction | none needed: results are paged by `rewrite` and read unbuffered | `paging.offset`, `paging.cursor` | built | 3 |
| Query Tool: AI assistant | Natural language to SQL | none | none | no | not planned |
| View / Edit Data | All rows, first or last 100, filtered rows; sort and filter dialog; read-only without a primary key; no insert through views | Browse (existing) | `DataPort.browse`, `count`, `apply`, `insertForm`; `Filter` trees | built in the engine, including keyless rows by `ctid` with a one-row check ([decision 6](18-multi-engine.md#open-decisions)) | 3 read, 4 write |
| Search Objects | Objects by name pattern and type | navigation filter and database search (existing) | `Catalog.search` | built for relations, routines, types, columns | 3 |
| (none) search in data | pgAdmin has none | database and table Search (existing) | `DataPort.browse` with filters per type | filter compiler built | 4 |
| Schema Diff | Compare two databases or schemas, generate the script; same major only | none | `compare` port: `pg-ddl` snapshots of both sides, `pg-alter` plan | API built (`POST /compare`): two databases or two schemas, on one server or two configured servers, across majors; every statement carries its safety class. Page built: the *Compare* tab of a database and of a schema picks the other side, groups the statements by object with their safety classes, leaves out what loses data until it is ticked and acknowledged, and copies, downloads or hands the kept script to the query page; it never runs it | built |
| ERD tool | Draw tables and relations, generate SQL, images; from a database, schema or table | Designer (existing), tab on a database and a schema | `Catalog.describe` relations; `DdlPort.relationChange`; pages in the local store (`saved_pages`) | built for PostgreSQL: canvas, arrange, zoom, foreign key by connecting columns and drop with preview, saved pages, SVG / PNG, link to the SQL definition. Not: the query builder | built |
| Backup | `pg_dump` in custom, tar, plain, directory formats; sections, object filters, options | Export (existing) | `nativeDump` (`export.nativeDump`), `packages/pg-dump` | built: Export page of database, schema and table (SQL script with COPY or INSERT and its switches, gzip or zip) | built |
| Backup: custom, tar, directory formats | Archive formats for `pg_restore` | none | none | no | not planned: no external programs ([engine notes](18-multi-engine.md#postgresql-engine-notes)); the SQL dump loads with `psql` |
| Backup globals, backup server | `pg_dumpall` (roles, tablespaces, all databases) | Export at server level (existing) | `nativeDump` + `accounts` | `pg-dump` `dumpGlobals` writes roles, settings, memberships, parameter privileges and tablespaces, compared with `pg_dumpall --globals-only` on 15 to 19, and the settings a role has in one database (`ALTER ROLE … IN DATABASE`), compared with `pg_dump --create`. Built: `GET /transfer/globals/options`, `POST /transfer/globals` and *Roles and tablespaces* on the server-level Export page, with a warning when the role cannot read password hashes; all databases in one file is not written | 4: all databases |
| Restore | `pg_restore`, or `psql` for plain files | Import (existing) | `nativeDump` (`import.nativeDump`) | built: Import page (SQL script, also pg_dump plain format; stop or continue on error; one transaction); custom-format archives not read | built |
| Import / Export data | `COPY` through `psql`: CSV, text, binary; columns, delimiter, quote, null, encoding, header, ON_ERROR | Import and Export (existing), per table and per query | `import.bulk`, `export.bulk`; data formats of `packages/export` | built: CSV and COPY text out of a table or query and into a table with its columns matched; binary format not offered | built |
| Maintenance | VACUUM (all options), ANALYZE, REINDEX, CLUSTER on database, schema, table, index | table and database Operations (existing) | `maintenance` | built: Operations page (VACUUM, ANALYZE, REINDEX with switches; sizes and last maintenance) | built |
| Grant Wizard | Grant on many objects at once | Privileges (existing page, new mode) | `accounts` | built: change kind `privilege-many` (objects of a schema one by one, or whole kinds as `ALL TABLES / SEQUENCES / ROUTINES IN SCHEMA`; one statement per kind, one transaction, preview with safety classes), `GET [db]/accounts/grantable?schema=` lists what it can name with each kind's privileges; the schema's Privileges page has the "Grant on many objects" mode (kind filter, select-all, the privileges every selected kind shares) | 4 single object; many objects at once 5 (built) |
| Reassign / Drop Owned, change ownership | Per role | Roles page | `accounts` | port and API built | 4 |
| Change password | Own password | existing Change password | `accounts.changeOwnPassword` | port and API built | 4 |
| PSQL tool | Terminal running `psql` | none | none | no | not planned: needs a binary and a shell. The console accepts `\.` COPY blocks; psql meta-commands are not executed |
| Debugger | Step through PL/pgSQL (needs `pldbgapi` preloaded, superuser) | none | none | no | not planned until requested |
| Dashboard: activity | Sessions, state, wait events, blocking pids; cancel, terminate; auto refresh | Processes (existing) | `activity` (`activity.cancel`, `activity.terminate`) | built: Activity page, cancel and terminate after a confirmation | built |
| Dashboard: locks | `pg_locks` | Processes, second tab (new) | `activity` | built: on the Activity page | built |
| Dashboard: prepared transactions | `pg_prepared_xacts` | Processes, third tab (new) | `activity` | not started | 4 (list, commit prepared, rollback prepared) |
| Dashboard: graphs | Sessions, transactions per second, tuples, block I/O | Status and Monitor (existing) | `status` | Status page: snapshot, per-database counters, top statements; live graphs not started | 4 (graphs) |
| Dashboard: configuration | `pg_settings` read-only | Variables (existing) | `settings`, `settings.write` (ALTER SYSTEM, reload) | built: Configuration page (search, set and reset server-wide, per-database values) | built |
| Dashboard: logs | Server log through `pg_read_binary_file` (superuser or `pg_read_server_files`) | new page | none | not started | 5 |
| Dashboard: system statistics | CPU, memory, disk (needs the `system_stats` extension) | none | none | no | not planned until requested |
| Dashboard: replication | `pg_stat_replication`, slots | Replication (existing page, PostgreSQL view) | `replication` | built: Replication page with publications, subscriptions and slots | built |
| Add named restore point | `pg_create_restore_point` | Replication page action | `replication` | not started | 5 |
| Pause / resume WAL replay | `pg_wal_replay_pause`, `pg_wal_replay_resume` (**unverified** as a pgAdmin menu item) | Replication page action | `replication` | not started | 5 |
| Reload configuration | `pg_reload_conf` | Variables page action | `settings.write` | port and API built | 4 |
| Storage manager | Files on the pgAdmin host | import upload directory (existing `UploadDir` / `SaveDir`) | engine-neutral | exists | 3 |
| Import / export servers | Server list as JSON | configuration import (existing) | engine-neutral | exists for MySQL keys | 3 with the `Servers[i]` keys |
| Cloud deployment | Create RDS, Azure, Google instances | none | none | no | not planned |
| AI reports | Security, performance, design reports by a language model | Advisor (existing, rule-based) | `status.advisor` | rules are MySQL's | 5: a PostgreSQL rule set |
| User management, MFA, LDAP, OAuth2 | pgAdmin's own accounts | sign-on pipeline | [sign-on across engines](18-multi-engine.md#sign-on-across-engines) | built (identity sources, login provisioning) | 4 |

## Beyond pgAdmin

Things PostgreSQL users expect that pgAdmin handles weakly or not at all.

| Capability | pgAdmin | Recommendation |
|---|---|---|
| Extensions as first-class | Install, update, drop; no marking of member objects, no available-versions browser | Phase 5: a page listing installed and available extensions (`pg_available_extension_versions`) with install, update (`ALTER EXTENSION … UPDATE`), drop and relocate; member objects carry an extension badge in the tree and are not offered for drop; extension types enter the type catalogue with a representation |
| `pg_stat_statements` | None (raw view only) | Phase 5 (`status.statements`): top statements by total time, calls, rows, I/O; reset; explain from a row |
| PostGIS | Geometry viewer on a result column | Built: `geometry` and `geography` map to the spatial representation with kind, SRID and dimensions as type facts; values round-trip as EWKB; the GIS visualisation on Browse and results; editing as EWKT and through the geometry editor (two-dimensional simple kinds) with the column's SRID; spatial filter operators; declarations in the type list. The geometry editor also opens from a grid cell, and a spatial column of an empty table is typed in the grid; `raster` and `topogeometry` are shown read-only with an explanation; GeoJSON export (RFC 7946, WGS 84) of tables and query results. Not built: a geometry editor for Z, M and curves, raster and topology viewers, KML (no MySQL export plugin writes it) |
| pgvector | None | Show `vector`, `halfvec`, `sparsevec` as lists with a dimension badge, truncate in the grid, HNSW and IVFFlat options in the index form |
| Scheduled jobs | pgAgent and pg_timetable nodes | **Built**: capability `jobs` (on where `pg_cron` is installed in the connection's database, normally `cron.database_name`), port `jobs`, the "Jobs" tab at the server and in that database: jobs (schedule, command, database, user, active; passwords in commands hidden), run history from `cron.job_run_details` paged newest first, schedule (`cron.schedule` / `schedule_in_database`), alter (`cron.alter_job`), unschedule, each previewed. Test server: `docker/dev.compose.yml` profile `pgcron` (:5421). pgAgent and pg_timetable not planned |
| TimescaleDB, Citus | None | Badges for hypertables and distributed tables so that chunks and shards do not flood the tree; nothing else until requested |
| Logical replication management | Publication and subscription dialogs; no lag view per subscription, no slot actions | Phase 5: publications and subscriptions with their state (`pg_stat_subscription`, `pg_stat_subscription_stats`), enable, disable, refresh publication, skip a transaction, drop slot; warn about inactive slots holding WAL |
| Partition management | Dialog fields inside the table dialog | Phase 5: a Partitions tab as for MySQL: list with bounds, sizes and row estimates, add, attach, detach concurrently, default partition; merge and split where the server has them (**unverified** in which major they shipped) |
| Row-level security testing | Policy dialog only | Phase 5: "view as role" in Browse (`SET ROLE` inside the page's transaction) and the policies that apply to a table per command |
| `pg_hba.conf` and ident | None | Read-only page from `pg_hba_file_rules` and `pg_ident_file_mappings` with the rule errors the server reports |
| Large objects | No node | List `pg_largeobject_metadata`, download, upload and unlink behind a capability; export them in the SQL dump (`lo_create`, `lowrite`) |
| Rows without a primary key | Read-only | Editable, addressed by `ctid` plus the row's values, refused unless one row matches (built) |
| Insert through an updatable view | Not supported | Offer Insert when `information_schema.views.is_insertable_into` says so |
| Schema diff across majors | Same major only | If built: compare `pg-ddl` models, which are version-independent, and write the change script with `pg-ddl` |
| Search inside definitions | Names only | Search function bodies and view definitions (`pg_get_functiondef`, `pg_get_viewdef`) from the database Search page |
| Non-superuser and managed services | Works, with errors on some panels | Every page degrades by capability; the phase 5 exit criterion already requires a non-superuser run without hard failures |
| Bloat and vacuum health | Statistics tab numbers only | Table list columns for dead tuples, last (auto)vacuum and analyze, transaction-ID age with a wraparound warning |
| Sequences out of step | None | After import and on the sequence page: compare `last_value` with the owning column's maximum, offer `setval` |
| Per-version features | Follows releases closely | Keep a version table per feature in the engine. 15: MERGE, publication column lists and row filters, `security_invoker`, NULLS NOT DISTINCT. 16: `pg_stat_io`, membership options INHERIT and SET, EXPLAIN GENERIC_PLAN. 17: `pg_stat_checkpointer`, MAINTAIN privilege, EXPLAIN MEMORY and SERIALIZE, failover slots, COPY ON_ERROR, JSON_TABLE. 18: virtual generated columns, NOT ENFORCED constraints, WITHOUT OVERLAPS and PERIOD, named and NOT VALID not-null constraints, OLD and NEW in RETURNING. 19: **unverified**; the catalogue and dump tests pass on 19.0, its new object options were not reviewed against the release notes |

## Gaps assigned to phases

Items that no phase named when this file was first written, in order of priority. Each is now part of the [phase plan](18-multi-engine.md#phases). Size: S up to two days, M up to a week, L more.

| # | Gap | Phase | Size |
|---|---|---|---|
| 1 | **Database and schema lifecycle**: create, rename, drop, owner, comment; database encoding, locale, template, connection limit, per-database parameters; schema default privileges. *Built* (forms and the Privileges page) | 4 | M |
| 2 | **Extensions, complete**: browse installed and available versions, install, update, drop, relocate; member objects marked in the tree and protected from drop; extension types in the type catalogue (PostGIS, pgvector, hstore, citext, ltree as known representations, others as text). *Built*: the Extensions page (available and installed, dependencies, install, drop); open: update and relocate on the page, member objects marked | 5, first | M |
| 3 | **Domains and range types**: read, create, alter, domain constraints | 4, with enum and composite types | M |
| 4 | **Table options**: storage parameters, autovacuum settings, tablespace, access method, unlogged, replica identity, inheritance, exclusion constraints | 4 (Operations and the constraint forms) | M |
| 5 | **Server-level dump**: roles, memberships, tablespaces, database settings and all databases, in the place of `pg_dumpall`; large objects in the database dump. *Partly built*: `dumpGlobals` in `pg-dump` (roles, memberships, role settings, parameter privileges, tablespaces). The route, the server-level Export page and the per-database role settings are built. Open: all databases in one script, large objects | 4 | M |
| 6 | **Foreign data**: foreign data wrappers, servers, user mappings and foreign-table editing, with secrets in options masked. *Built*: object kinds, `pg-alter`, a tree node per kind under *More objects* and the list pages; open: a dedicated page per object | 5 | M |
| 7 | **Rules, event triggers, extended statistics, aggregates, collations, casts, languages, FTS configurations and dictionaries**: tree nodes with the definition from `pg-ddl` (read-only), drop and comment; create and alter forms only for rules, event triggers, extended statistics and collations. *Built server side*: every one is an object kind with list, properties, definition and drop (also operators, operator classes and families, FTS parsers and templates, access methods, conversions, transforms); rules and event triggers have forms. Each kind that has objects is a node of the tree (*More objects*, below its schema or its database) opening the list page. Open: comment editing, forms for extended statistics and collations | 5 | L |
| 8 | **Prepared transactions, LISTEN / NOTIFY, server log**: the three dashboard and Query Tool panels with no port method yet; needs an event item in `ResultItem` and two `activity` methods | 4 (prepared transactions), 5 (the others) | M |
| 9 | **Replication actions**: slots (create, drop, advance), restore points, pause and resume replay, promote. *Partly built*: publications and subscriptions (create, alter, drop, enable, disable, refresh) and slots (create, drop) through `replication/actions`. The Replication page offers them. Open: slot advance, restore points, pause and resume replay, promote, skip a transaction | 5 | S |
| 10 | **Schema diff** between two databases or schemas, across servers and majors. *Built* (`compare` port, `POST /compare`, the Compare tab). Open: privileges are not compared; across majors a view can be reported as changed because the two servers print its query differently | 5, last | L |
| 11 | **PostgreSQL advisor rules** (vacuum, wraparound, unused and duplicate indexes, sequences near their limit, settings), replacing the MySQL rule set behind `status.advisor`. *Built* in 1.4.0: fifteen rules and nine monitor charts over `pg_stat_*` (`StatusPort.advise`, `charts`; [the rules](../reference/postgresql-advisor.md)) | 5 | M |
| 12 | **Tablespaces**: list with sizes, create, alter, drop | 5 | S |
| 13 | **Grants on many objects at once** (the Grant Wizard's use) and per-object statistics tabs. *Grants on many objects built*; statistics tabs open | 5 | S |
| 14 | **PostGIS in the GIS pages**, pgvector display, `pg_cron` jobs page. *Jobs page built* | 5 | M |
| 15 | **CSV import over `COPY FROM STDIN`** with ON_ERROR handling on 17 and later (phase 4 names the dump import; the data-format import has no line). *Built*: the Import page reads CSV and COPY text with columns matched | 4 | S |

Not planned, with the reason in the tables: server groups, pgAgent and pg_timetable, EDB-only objects, archive dump formats, the PSQL tool, the debugger, system statistics, cloud deployment, the AI assistant, security labels, edit pages for base types, operators, operator classes and FTS parsers and templates.

## Counts

- Object rows: 65. With a definition written by `pg-ddl`: 48. Built with a form or page (Phase column *built*): 27. Not planned: 13. The rest are owned by a phase.
- Tool rows: 47. Built with a page: 16. Not planned: 7. The rest are built on the engine side only, or owned by a phase.

The counts are of this file's rows and change with it.
