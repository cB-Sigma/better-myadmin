# Changelog

All notable changes to BetterMyAdmin. Versions follow [Semantic Versioning](https://semver.org/).

## 2.0.2 (2027-01-02)

### Changed

- **Two-factor authentication: a new authentication app secret has 32 characters** (was 16), like
  the one phpMyAdmin generates with the pragmarx/google2fa 9 it installs. Secrets already set up
  keep working.

### Fixed

- **Central columns: changing a column to NOT NULL works.** Editing a column of the central list
  (inline or through the multi-edit form) with Null unticked failed with a syntax error
  (`col_isNull = ,`), as in phpMyAdmin; it now stores the column as NOT NULL.
- **OpenDocument Spreadsheet export of TIME values beyond a time of day.** A TIME such as
  `838:59:59` or `-01:00:00` is now written as that duration (`PT838H59M59S`, `-PT01H00M00S`)
  instead of `PT00H00M00S`, and fractional seconds are kept.
- **Login captcha:** a response of `0` is sent to the verification service instead of being
  reported as missing, and when the client address is unknown the verification request leaves
  `remoteip` out instead of sending `0`.
- **Changing a column: a value that only reads as the same number is a change.** A length of
  `10.0` for `10`, or a default of `1e1` for `10`, was taken as unchanged, so saving the form
  altered nothing; the column is now altered. A new name still has to differ from the old one as
  text and as a number.
- **Indexed columns are matched by their exact name.** The structure page's Index icon, the
  `ADD PRIMARY KEY` that comes with AUTO_INCREMENT, and the temporary BLOB step before a collation
  change compared column names as numbers where they looked like numbers (`01` matched an index on
  `1`) and counted the expression of a functional index as a column; they now use the column
  names as they are.
- **Configuration storage: a clear error when `create_tables.sql` is missing.** Creating the
  storage on the check-relations page without the SQL file, or with one that holds no
  `CREATE TABLE` statement, failed with a server error; it now says that the file is missing or
  holds no valid queries, and names its path.
- **Paging keeps the number of rows.** The Begin, Previous, Next and End buttons and the page
  selector of the results grid now send the number of rows too, so a query that had dropped out
  of the remembered grid states (the last 10 queries are kept) no longer falls back to
  `$cfg['MaxRows']` on the next page.
- **SQL export of an empty geometry value.** A zero-length GEOMETRY value is exported as `''`
  instead of `0x`, which is not a valid SQL value.
- **The signon return cookie is removed with the attributes it is set with.** The cookie that
  remembers the page a SignonPage interrupted was set with `HttpOnly` and `SameSite=Lax` but
  removed with its path only; both now use the same attributes (and `Secure` on HTTPS), so
  browsers that match a removal on them drop it.

### Security

- **Zoom search `maxPlotLimit`: checked, not affected.** phpMyAdmin 5.2.4 fixes a POST-only SQL
  injection through the Zoom search's "Maximum rows to plot" (b299402631 by William Desportes),
  whose value was appended to `LIMIT` unchecked. BetterMyAdmin only accepts a positive integer
  there (the request schema refuses anything else before a query runs), so it was not
  vulnerable; a regression test now sends the injection payloads (`security.test.ts` "U1",
  `docs/reference/security-review.md`).

### Upstream

- Synced to phpMyAdmin b64dae098b (63 commits, many of them fixes of the 5.2 branch merged into
  master and Kamil Tekiela's clean-up of phpMyAdmin's TypeScript):
  - ported from phpMyAdmin 723240a952 by Kamil Tekiela: the ODS export of TIME values (above);
  - ported from phpMyAdmin b44a9304a7 by Kamil Tekiela: NOT NULL in the central columns (above);
  - ported from phpMyAdmin 5118ea7591 and bd10a70add by Rowan Merewood: the captcha response and
    the missing client address (above), with the test of 4af123e60b by William Desportes;
  - ported from phpMyAdmin 7446eb541d by Kamil Tekiela: the create-database form leaves the empty
    name to the browser's required check (the script's own alert behind it could not be reached);
  - translations: Khmer corrections (231366aba3, William Desportes; cce80edb05, Clément Ferrier):
    four wrong translations are withdrawn, so those messages show in English;
  - already behaving like the fix: the login form no longer regenerates the session each time it
    is shown (1fff356aa5, Arturo DERGAL - YorkHost; BetterMyAdmin never did), the 2FA QR code is
    an image again (3f6ecade36, Victor Solano; ours is drawn as SVG), a temporary import file is
    deleted once (c4d3a8dc0b, Jerry Martinez), and the table search operator change
    (940c0eb0a1, Kamil Tekiela); new or stricter parity cases cover the first two;
  - not applicable: the other script clean-ups, type hints, test, CI and release-script commits,
    the composer audit exceptions for slim/psr7 and twig/twig (23eb564047, d4fee644e0; no PHP
    runs in BetterMyAdmin), and the 5.2 branch translations, which the merge into master did not
    carry into its catalogues. See `tools/upstream/ledger.json`.
- Synced to phpMyAdmin d091662b51 (15 commits):
  - ported from phpMyAdmin 979029c4b1 and 2b53e331cb by Nicolai Ehrhardt, in the form the merge
    831e6549ff gave them: the error when `create_tables.sql` is missing (above);
  - ported from phpMyAdmin f23588221f by Kamil Tekiela: the strict comparison of a changed
    column with its original values (above);
  - ported from phpMyAdmin d22074f197 by Kamil Tekiela: indexed columns matched by name, without
    the expression parts of a functional index (above);
  - ported from phpMyAdmin c25b249bb5 by Kamil Tekiela: the test that the typed rows keep their
    comment and MIME values when columns are added to the create-table form (unit and end-to-end
    checks; BetterMyAdmin already kept them);
  - translations: English (United Kingdom) (4c73530560, Andi Chandler), now complete, and French
    (b0c4cba7b5, Clément Ferrier);
  - already behaving like the fix: the column form's rows get their own comment and MIME values
    (d20135b9b8, Kamil Tekiela) and the normalization wizard's new columns start empty
    (644ff4c4f4, Kamil Tekiela);
  - not applicable: refactors with the same output (32dc9f7b0b, feb6b52c55), PHPUnit-only changes
    (633327c018, 78e011b127) and the 5.2 branch translations (6d36a932f9, 32de69aee4), which the
    merge into master did not carry into its catalogues. See `tools/upstream/ledger.json`.
- Synced to phpMyAdmin 45494552b2 (33 commits, mostly the 5.2 branch's fixes for phpMyAdmin
  5.2.4 merged into master):
  - checked against phpMyAdmin b299402631 by William Desportes: the Zoom search `maxPlotLimit`
    SQL injection; BetterMyAdmin was not affected (see Security);
  - ported from phpMyAdmin 8bd27650a8 by Sanket Patel and 37d4be7ede by William Desportes:
    paging keeps the number of rows (above);
  - ported from phpMyAdmin ad2eb6ffc2 and a143ef3664 by Zih-Hong Lin, as the net result of both:
    the SQL export of an empty geometry value (above);
  - ported from phpMyAdmin e5a43d56bc by Michał Fox and 526ed5bc2c and 6033a15988 by William
    Desportes: cookies removed with the attributes they are set with (above);
  - ported from phpMyAdmin 54c5c00d11 and 84ce34f145 by William Desportes: the tests of the
    case-insensitive character set list and of requests through a proxy, imported as unit tests;
  - ported from phpMyAdmin bad58c858c by William Desportes: the `AvailableCharsets` documentation
    says mbstring matches the names case-insensitively;
  - translations: Portuguese (b032b79bdd, Horus68) and Slovenian (ba7899b5e1, Domen);
  - already behaving like the fix: the character sets of `AvailableCharsets` matched
    case-insensitively, so `SJIS` is offered with mbstring (f90657fd40, Eyüp Can Akman), requests
    through a proxy keep their method, body and headers (1ff0b9013f, Clément FERRIER), sort links
    keep the number of rows (10428fa160, William Desportes), and the version check opens a request
    only when it fetches (259588b6ec, c7775a728b);
  - not applicable: ChangeLog entries, PHPUnit-only changes, the Scrutinizer configuration and the
    5.2 branch translations (82637dd721, 67acc12307), which the merge into master did not carry
    into its catalogues. See `tools/upstream/ledger.json`.

## 2.0.1 (2026-12-27)

### Changed

- **Editing a cell on PostgreSQL, SQLite and SQL Server saves it on Enter, as on MySQL.** The grid
  of these engines collected every edit until **Save** in its footer; it now follows
  `$cfg['SaveCellsAtOnce']` (Settings, Main panel, Browse mode: "Grid editing: save all edited
  cells at once") like the MySQL grid. With the setting off, the default, a cell is saved when you
  press Enter or leave it with a changed value, on the Browse page and in an editable result of
  the SQL page. A cell the server refuses keeps what you typed, marked, with the server's message
  under its row, until you type a value it takes, press **Save** to try again or **Discard** it;
  a row someone else changed still offers to reload or to save anyway. A new row waits for
  **Save**, and deleting asks and then deletes, as before. Turn the setting on to get the earlier
  behaviour back: nothing is written until **Save**, with **Preview SQL** first.
- The CodeQL workflow added in 2.0.0 is removed: the organisation enforces GitHub's default setup
  for code scanning, which rejects the results of a workflow of the repository's own.

### Upstream

- Synced to phpMyAdmin 5ae9073ce2 (9 commits, all translations):
  - translations: Khmer (1433a64502, SeyhaLite), now 85 % translated, so like a phpMyAdmin
    release BetterMyAdmin offers it in the language selector ("ខ្មែរ - Khmer"; 49 languages, was
    48); Japanese (4d479c26f6, Fujiwara Software), Swedish (29b8e48da0 and efdfac8d64, Daniel
    Nylander), Tajik (418a9fea94, 53136fd2bb and a7cd2a8d25, ibragimov; still too little translated
    to be offered) and the catalogue refresh (6caeeb722f, phpMyAdmin bot);
  - not applicable: a Khmer correction (fecb654bce, liviuconcioiu) that Weblate's merge 5ae9073ce2
    did not keep, so phpMyAdmin at the pin does not have it either. See
    `tools/upstream/ledger.json`.

## 2.0.0 (2026-12-22)

BetterMyAdmin 2.0 is the first release announced with all four engines: MySQL and MariaDB, and
since 1.6.0 PostgreSQL, SQLite and Microsoft SQL Server, each with browsing, editing, structure,
SQL, import and export, and the agent API, and users and privileges where the engine has them. The major version marks that
milestone. **Nothing breaks on the way from 1.x:** configuration files, environment variables,
the container image's settings and the API stay as they were. What to know when upgrading:

- The container image runs Node.js 26 on Debian 13 and no longer contains npm, npx or corepack.
- A MySQL account using `caching_sha2_password` on a connection without TLS still logs in as
  before; the new `server_public_key` and `allow_public_key_retrieval` settings let you pin the
  server's key or forbid asking for it (see "Passwords on a connection without SSL").
- Running from a checkout: SQLite servers need Node.js 22.20 or later.

This release includes everything prepared as 1.6.1 and 1.6.2, which were not published on their own.

### New

- **Guides: single sign-on with OpenID Connect, and with Microsoft Entra ID.** Step by step, for
  any provider (Keycloak, Okta, Google, Authentik, Zitadel, …) and for Entra ID: the client
  registration, the creator account each database server needs, the Docker and configuration
  file setups, several servers behind one page, who may sign on, tokens of agents and machine
  clients, logging out, and the messages of what goes wrong.
- The example module `apps/server/examples/signon-oidc.mjs` takes all its settings from
  environment variables, so the Docker image can use it as it is: the provider and its claims,
  the creator account per server, and a gate of allowed e-mail domains, groups and machine
  clients, and an access service. A machine client must now be listed (`SIGNON_ALLOWED_CLIENTS`)
  to sign on through it.
- Sign-on: `shortenNames` of the login policies shortens a name longer than MySQL (32 characters)
  or MariaDB (80) stores to its start, `~` and eight hexadecimal digits, as PostgreSQL and SQL
  Server already do. Engine interface revision 7: `loginName` takes `{ shorten }`.

- **`Servers[i].server_public_key` and `Servers[i].allow_public_key_retrieval`** (MySQL servers
  reached over TCP without TLS; `control_server_public_key` and
  `control_allow_public_key_retrieval` for the control link). A `caching_sha2_password` account,
  the default of MySQL 8.0 and later, sends its password encrypted with the server's RSA public
  key whenever the server has no cached entry for it: on the first login after a restart, after
  `FLUSH PRIVILEGES` and after a changed password. mysql2 3.26 refuses to ask the server for
  that key unless told otherwise, because the answer cannot be verified and someone in the path of
  the connection can give a key of their own and read the password. BetterMyAdmin keeps asking by
  default, as PHP's mysqlnd does for phpMyAdmin, so existing installations work unchanged;
  `server_public_key` names the key instead (a PEM file or the PEM itself), and
  `allow_public_key_retrieval: false` forbids asking: such a login then fails with error 2061,
  which names the settings. In the container image: `BMA_SERVER_PUBLIC_KEY`,
  `BMA_SERVER_PUBLIC_KEY_BASE64` and `BMA_ALLOW_PUBLIC_KEY_RETRIEVAL=0` (and their per-server
  forms). TLS (`ssl`) remains the proper fix; the documentation says why ("Passwords on a
  connection without SSL").

### Changed

- OpenID Connect: a token whose groups claim was replaced by a reference (`_claim_names`, or
  `hasgroups`), which Entra ID sends for a person in more groups than fit in a token, is refused
  with a message that says so, instead of being read as "no groups". `groupsOverage: 'none'`
  keeps the old reading.
- The container image runs Node.js 26.15.1, the Active LTS (supported until April 2029), on
  Debian 13 (trixie), instead of Node.js 22.23.4 on Debian 12 (bookworm). Its SQLite, the one inside
  Node, is 3.54.1 (was 3.53.4), and `node:sqlite` no longer prints an `ExperimentalWarning` there.
  The image no longer contains npm, npx or corepack: the server runs on node alone. Installing from
  a checkout still needs Node.js 22.5 or later (22.20 for SQLite servers); on Node 25 and later,
  which ship without corepack, install pnpm with `npm install -g pnpm@10`.
- Known vulnerabilities in the image, by Trivy 0.77.0 with its database of 2026-12-19: 206
  (none critical, 50 high, 78 medium, 67 low, 11 unknown), down from 385 in the 1.6.0 image
  (3 critical, 91 high, 177 medium, 104 low, 10 unknown). In the Debian packages: 205, none
  critical and none with a fix available (1.6.0: 266, 53 with a fix); in npm packages: 1 (1.6.0: 53,
  nearly all in npm's own dependencies). esbuild's binary has none (1.6.0: 66, in the Go standard
  library it was built with).
- esbuild 0.28.2 (was 0.25.12) and tsx 4.23.15 (was 4.19.4). tsx now loads through
  `module.registerHooks()`, so Node 26 no longer warns that `module.register()` is deprecated
  (DEP0205), and the launcher no longer hides that warning.

### Fixed

- SQL Server: the list of SQL Server Agent jobs could take 30 seconds or more, and time out, while
  the Agent was busy (starting a job, for one). It asked the Agent for every job's run state
  (`sp_help_job`), which it does not show; it now reads the jobs, their steps and schedules from
  `msdb` alone.
- Sign-on made no SQL Server logins: the application's sign-on page and the agent API knew only
  MySQL and PostgreSQL, and answered 502 for a server of engine `mssql`.
- Sign-on: a login name the database server cannot store (an e-mail address longer than MySQL's
  32 characters) gave the page's 502 "The database login could not be prepared" and the agent
  API's 500. Both now answer 403 with the reason.
- SQLite servers need Node.js 22.20 or later, not 22.16 as documented. Node 22.16 to 22.19 do not
  bind values to numbered parameters (`?1`), which the engine's own statements use, so most pages
  failed with "column index out of range" there. On an older Node the engine now refuses to open a
  database and says which Node it needs. The 1.6.0 container image (Node 22.23.4) was not affected.

- Container image: `BMA_SSL_VERIFY=0` (and `PMA_SSL_VERIFY=0`, `BMA_SSL_VERIFIES`) had no effect.
  Only `1` was read, as in the phpMyAdmin image, and that is the default, so the verification of
  the server's certificate could not be turned off with the variable. `0` now turns it off.

### Security

Found with GitHub's code scanning (CodeQL); each fix has a test with the input that was slow or
that reached a prototype.

- **Regular expressions that took quadratic or exponential time** on text a user, an uploaded file
  or a database server controls, each of which could hold the server's single event loop, and so
  every user's requests, for seconds to minutes: a statement that starts with many unclosed `/*`
  (MySQL, whether a connection can be reused: exponential), a `USE` of a name with many `;`, a
  number value of many digits followed by something else (MySQL, SQLite, the graph export, the
  navigation width), a base64 value with many `=` inside, the `-- ` comment at the end of an
  expression (SQL parser), a bookmark of many `/*` with a placeholder, a tracking log, a CSV import
  with `REPLACE` into a table with an odd column name, the `CREATE … TABLE` statements of an
  import, the `[key]` names of an export form, the column names of the code export, a syntax error
  message of MySQL, a SQL Server type name, the batches of a SQL Server dump, SQL Server's XML
  plans (now read in one pass, character by character), the table line of a PostgreSQL
  publication. They are now written so that each character is read a bounded number of times, or
  replaced by a few lines of code.
- **Prototype pollution**: a database, table or alias named `__proto__` or `constructor` in a
  `SELECT` that is exported, in a table's UI preferences, in the PDF schema, a preference path, or
  an export form field could set properties of `Object.prototype` in the server process. Those
  maps now have no prototype, or are written with own properties only.
- The agent API's connection pool key was a plain SHA-256 of the user name and password: one that
  leaked (a log, a heap dump) could be tested against guessed passwords offline at GPU speed. It is
  now an HMAC under a random key made when the process starts, so the same credentials still reuse
  their pool and a key says nothing without the process's memory.
- The import of an ODS, XML or MediaWiki file into a server of another engine reported why the file
  could not be read by cutting the tags out of the HTML message with a regular expression. The
  message is now made as text from the start (`ImportMessage.text`) and is shown as text.
- The search form's check of an integer list (in the browser) backtracked exponentially on a
  long value.
- The GitHub workflows `ci` and `nightly` give their token read access to the repository only.

- **mysql2 3.26.1** (was 3.24.6), for GHSA-f763-mv98-7rv9: the driver's client-side formatting of
  values (`?` placeholders, `escape`, `format`) escaped with backslashes also in a session whose
  `sql_mode` has `NO_BACKSLASH_ESCAPES`, where `\'` ends the string. BetterMyAdmin does not use
  that formatting: its statements are complete texts written with its own escaping, which follows
  the mode, or are prepared on the server. An integration test now sends the same hostile values
  all three ways in such a session. 3.26.1 rather than 3.25.0 for two more fixes it has: plaintext
  packets injected before the TLS handshake completes are rejected, and the compressed protocol
  (`Servers[i].compress`) no longer loses its packet order after 16 MB.
- **semver 6.3.2** (was 6.3.1, a build-time dependency of the web app through `@babel/core`), for
  GHSA-rfgr-cjwv-66j6.

- Code scanning runs from the repository's own CodeQL workflow (`.github/workflows/codeql.yml`,
  JavaScript/TypeScript and the workflows, the default query suite), which leaves tests, the parity
  harnesses and `spikes/` out (`.github/codeql/codeql-config.yml`). The remaining CodeQL findings in
  shipped code are fixed: regular expressions that could backtrack are replaced by linear code (an
  `UPLOAD_LIMIT` quantity, `dirname()` in an imported `config.inc.php`, the advisor's messages),
  the setup page's "switch to HTTPS" link changes only the protocol, the SQL editor's plain-text
  lint message uses the shared tag stripper, and the DOT export escapes in one pass. `dirname('/')`
  in an imported `config.inc.php` is now `/`, as in PHP (it was `.`).

### Upstream

- Synced to phpMyAdmin d65e47a25d (13 commits):
  - ported from phpMyAdmin cfc676af18 by William Desportes: the MariaDB and MySQL knowledge base
    (williamdes/mariadb-mysql-kbs) is 1.4.0. The documentation links of MariaDB's variables on the
    Variables and Status pages go to MariaDB's current documentation (mariadb.com/docs/server/…)
    instead of the old knowledge base, and the knowledge base lists 3,187 variables (was 3,059);
  - ported from phpMyAdmin 48abf32f10 by Kamil Tekiela: the expectations of the settings'
    documentation links (`Servers/1/` links `cfg_Servers_`) are imported as tests;
  - translations: Czech (b56f5c0504, Adam Havránek) and the catalogue refresh (d65e47a25d,
    phpMyAdmin bot);
  - not ported: phpMyAdmin's error handler now returns true (9ca910ebf2), which as a side effect
    lets an invalid "Hide databases" pattern (for example `ab(`) through the Settings validation
    and stores it. BetterMyAdmin keeps refusing it with the pattern's error, as phpMyAdmin did
    before (parity exception Q78);
  - not applicable: phpMyAdmin's minimum PHP version 8.3 (90f29aa56d; the reference instance runs
    on PHP 8.3), and refactors of phpMyAdmin's PHP with the same output: the empty version check
    response (bf58798bb9), redundant checks of an uploaded file (daf772ba12), a type hint
    (4361305ff4), the documentation link helper (a39317bcb3), two tests (b076953a9d, 9f22f46445),
    and phpMyAdmin's Twig lint command (b7d6e2e4d1, recorded earlier). See
    `tools/upstream/ledger.json`.

### Tests

- The nightly run tests SQL Server 2019 and 2025 (every push already tests 2017 and 2022), and
  SQLite on Node 22.20 and the latest Node 24.
- Every push now also runs the SQLite engine suite and the SQL console tests over SQLite, which
  only ran locally before.

## 1.6.0 (2026-12-15)

### New

- **Agent API and MCP: two more tools on every kind of server.** `list_objects`
  (`GET /databases/<db>/objects`) lists what a database holds beside its tables and views:
  functions, procedures and events on MySQL and MariaDB; sequences, functions, procedures and
  types on PostgreSQL; procedures, functions, triggers, sequences, synonyms and types on
  SQL Server. `get_definition` (`GET /databases/<db>/definitions/<kind>/<name>`) returns the
  statements that create a table, view or one of those objects. Both only read, and a server
  lists them, and the kinds they take, only where it has them.
- **Agent API and MCP: `describe_table` names a table's triggers** on every kind of server, each
  with the statement that creates it, and on MySQL and MariaDB also the foreign keys (both
  ways) and check constraints that the other servers already gave.
- **SQLite has query plans.** The Explain page and the agents' `explain` show the steps of
  `EXPLAIN QUERY PLAN` as a tree, for one `SELECT`, `INSERT`, `UPDATE` or `DELETE`. Nothing runs,
  so it works on a file a person may only read. SQLite estimates no costs and measures nothing:
  the page has no cost columns and no ANALYZE box there.
- Agent API: a statement's `insertId` on SQLite (the rowid of the inserted row), as on MySQL.
- The profile of a server (`GET /api/agent/v1/servers/<n>`) has `objectKinds`, `definitions` and
  `querySchema`.

### Changed

- Agent API and MCP: `schema` on `query` and `explain` is taken on PostgreSQL only. SQL Server and
  SQLite accepted it and did nothing with it, since neither lets a connection say where names
  without a schema are looked up; they now refuse it (`UNSUPPORTED`), and their MCP tools no
  longer list the argument. Write `schema.table` in the SQL. `schema` still names where a table
  or object is in `list_tables`, `describe_table`, `list_objects` and `get_definition`.
- MCP: a value outside the ones a tool lists for an argument (`kind`) is an error of the protocol.
- `explain` with `analyze` is refused wherever the server cannot measure a plan, by the new
  capability `query.explain.analyze`, instead of being left to each engine.

### Fixed

- SQLite: `EXPLAIN` in front of a `PRAGMA` did not stop SQLite from acting on the PRAGMA, so
  `EXPLAIN PRAGMA …` could set a value the SQL page refuses to set, also on a read-only run. An
  explained PRAGMA now follows the rules of the PRAGMA itself.
- SQL Server: the definition of a table read by a login without `VIEW DEFINITION` had a `CHECK`
  with no expression and no defaults. Such a definition now leaves those parts out and says so
  in a warning.
- The documentation said SQL Server had no `explain` for agents. It has, with `analyze`.

### Security

- DOMPurify 3.5.0 (from 3.4.17): two `SAFE_FOR_TEMPLATES` bypasses. BetterMyAdmin does not set
  that option, so it was not exposed.
- tar 8.0.4 under `@tailwindcss/oxide` (from 7.5.22): the extraction advisories of tar 7. tar
  is only used at build time, by Tailwind's install fallback, and is not in the image.

## 1.5.0 (2026-12-14)

SQL Server and SQLite are stable: both have the pages phpMyAdmin has for a server of theirs,
tested on SQL Server 2017, 2019, 2022 and 2025 and on SQLite files with per-person access rules.

1.4.0 was not published on its own: this release also brings everything listed under 1.4.0 in
CHANGELOG.md, including PostgreSQL marked stable.

### New

- **SQLite: export, import, maintenance and settings.** A SQL dump of a table or a database (as
  `sqlite3 .dump` writes it), CSV export and import, a downloadable copy of a whole database file,
  `.sql` import as one transaction, the Operations page (integrity and foreign key checks,
  `ANALYZE`, `optimize`, `REINDEX`, `VACUUM`) and a Configuration tab of each database's PRAGMAs.
  Every path follows the per-person access rules.
- The home page of a PostgreSQL, SQL Server or SQLite server links to the server's pages; the list
  of capabilities is folded away.
- **SQLite: forms for tables and the other objects.** Create, alter, rename, drop and empty
  tables; indexes (unique, partial, on expressions), table constraints, views and triggers; every
  change shows its statements first. Where SQLite has no `ALTER TABLE` for a change, the table is
  written again in one transaction as SQLite documents it, with its rows, rowids, indexes and
  triggers, and rolled back if a foreign key, view or trigger would break.
- **SQLite: the Designer edits foreign keys**, tables are copied (within a file or into another
  file the person may change), and the normalization wizard, Find and replace and Zoom search
  work on SQLite tables. The Tracking page records the statements of the SQL page.
- A SQLite file a person may read and not change has none of these forms, and the server refuses
  the requests.
- **SQL Server: export and import.** A database, schemas or objects export as a T-SQL script with
  `GO` batches in dependency order (rows as `INSERT` with `SET IDENTITY_INSERT`, values written
  exactly, triggers last); scripts import batch by batch as sqlcmd reads them (`GO n`, UTF-16),
  stopping at the first error or going on, optionally in one transaction; CSV and tab-separated
  text go both ways for a table or a query.
- **SQL Server: structure.** Forms that create, change and drop databases, schemas, tables
  (identity, computed and `rowversion` columns, named defaults, collation), keys, indexes
  (clustered or not, included columns, filtered), foreign keys, checks, views, procedures,
  functions, triggers, sequences, synonyms and user-defined types. Every change shows its
  statements first; what SQL Server ties to a column (defaults, keys, indexes, checks, computed
  columns) is dropped and put back around the change, in one transaction. A change that loses
  data waits for a tick.
- **SQL Server:** an Execute form for procedures and functions (return value and `OUTPUT`
  parameters as a row), foreign keys added and removed in the Designer, copying a table into
  another schema or database, find and replace (regular expressions on SQL Server 2025), Zoom
  search, the normalization wizard, sequences in the tree and the search, and a notice above a
  table without a key that is browsed with no sort order.
- **SQL Server administration.** Logins, server and database roles, database users and
  GRANT/DENY/REVOKE at server, database, schema and object level, with the password policy
  options; changing one's own password; sign-on creates SQL logins. The status page with a live
  monitor and an advisor of twenty rules, sessions with blocking and Kill, the server
  configuration and database options, index and statistics maintenance, DBCC checks and shrink,
  and estimated and actual query plans (also in the agent API). A login without VIEW SERVER STATE
  or the other permissions gets the pages it can use and a reason for the rest. A page of
  server-level permissions, a Deny column in the grant form, and the default schema and roles of
  a login's database users. SQL Server Agent jobs: steps, schedules, history, enable and
  disable, run now and delete, as far as the login's msdb roles allow, and a clear message when
  the Agent is not running (the development containers now start it). Replication and
  availability groups stay out of scope. Tested on SQL Server 2017, 2019, 2022 and 2025.
- **Emptying a table** from its Operations page on PostgreSQL and SQL Server (`TRUNCATE TABLE`,
  shown first), as on SQLite.
- **SQL Server: copying a whole database**, by creating it and loading the export of the source.
- **SQL Server: logins, server roles and server permissions as one script** (Export of the
  server), password hashes and SIDs kept; without CONTROL SERVER a login is made disabled with a
  random password, and the script says so.

### Changes

- **The query page asks first** before a `DROP`, a `TRUNCATE`, or a `DELETE` or `UPDATE` with no
  `WHERE`, on every engine, as phpMyAdmin does on MySQL (`$cfg['Confirm']`).
- Engine interface revision 6 (docs/architecture/18-multi-engine.md): every member is optional;
  the capabilities `export.file`, `structure.empty` and `edit.findReplaceRegex`, settings of one
  database (`SettingsPort.level`), copies between databases (`DdlPort.copiesBetweenDatabases`),
  account attributes, grantees and DENY in privilege reports, the step model of jobs, and the
  form readers engines share (`formReader`, `listOf`). The conformance kit gained the transfer,
  settings, accounts, emptying and copy checks, and a bulk export read back into a copy.
- The script of the server's accounts is saved as `<server>-globals.sql` on every engine (was
  `-roles-and-tablespaces.sql` on PostgreSQL), and its page is titled for any engine.
- The development containers of SQL Server start the Agent (`MSSQL_AGENT_ENABLED`); CI's SQL Server
  jobs do too.

### Fixes

- A server page that the server's engine does not have (Export or Replication on SQL
  Server) shows "not available" at once instead of the page frame first.
- SQL Server: a query that draws from a sequence (`NEXT VALUE FOR`) failed on the SQL page, which
  put a row limit around it; it now runs as written.
- The preview of a copy of a whole database showed an error where the copy itself goes through
  the dump.
- SQLite offered no regular expressions in Find and replace, which it has.
- The privileges page asked a PostgreSQL server for a list of grantees it does not have (a 404 on
  every visit); it now asks only an engine that says it has one.

### Docs

- The SQL Server, SQLite and PostgreSQL pages describe what is built and mark SQL Server and SQLite
  stable; README's table of databases, the FAQ, requirements, setup and configuration say so too.
- SQLite's page notes that Node's `node:sqlite` module is itself still marked experimental by Node.

### Upstream

- Synced to phpMyAdmin 62d3c58aaa (19 commits):
  - ported from phpMyAdmin 07ee973535 by Lazizbek Ergashev: a regular-expression Find and replace
    keeps letter case where the column's collation ignores it (`AB1` and `Ab1` are each replaced).
    The PostgreSQL and SQLite previews now list such values apart too; SQL Server already did;
  - ported from phpMyAdmin edec1790c1 and 5e48ad0dba by Lazizbek Ergashev: the SQL export of a
    query's result leaves out the table's generated columns, and writes no data when only they
    were selected;
  - translations: Latvian (67d2331f41, ℂ𝕠𝕠𝕠𝕝), French (bd06cd1f4e, William Desportes), Tajik
    (06191e3123, Maurício Meneghini Fauth) and the catalogue refresh (61b1d06a14, phpMyAdmin bot);
  - not applicable: the descending sort of a function-named column (88d82413bb; master's sorting
    never had that bug), the missing `field_name` of the reserved-word check (26fdc3c492; our
    request validation already refuses it, now covered by a test), the empty HTTP response headers
    (679a39777d; no PHP HTTP client here), phpMyAdmin's CI on PHP 8.7 (050d343bef), and the 5.2
    branch's translations, test fix and change log entries. See `tools/upstream/ledger.json`.
- `pnpm upstream:check` reads the paths of phpMyAdmin's 5.2 branch (`libraries/classes/`,
  `templates/`, `po/`, …) as their master paths, so its fixes merged into master are listed as
  behaviour, not tooling.

## 1.4.0 (2026-12-13)

### New

- **PostgreSQL support is stable.** Everything below makes a PostgreSQL server as complete as a
  MySQL one for routine work; the PostgreSQL page lists what it still does not have (console
  bookmarks in the drawer, tracking of other clients' statements, a few transformations,
  shapefile import). PostgreSQL 15 to 19 are tested.

- **The same shell on every server.** PostgreSQL, SQL Server and SQLite servers now have:
  - the user's Settings pages, kept in BetterMyAdmin's own store when `DataDir` is set and in the
    session otherwise (a notice says which); two-factor authentication where the store is kept;
  - the bottom console with its history and options, keyboard shortcuts, and the command palette
    (levels, recent tables, commands, and objects of every kind the engine's search finds);
  - **foreign keys in the data**: a key value in Browse and in query results links to the row it
    refers to, composite keys and keys into another schema included, and the insert, edit and
    table search forms have a "browse foreign values" picker;
  - **the browse grid's tools**: hiding, showing and reordering columns, a page size of your choice
    and "Show all" (at most 10,000 rows), Edit, Copy and Delete on each row, and Copy or Export (CSV,
    JSON, clipboard) of the selected rows; the insert form takes several rows, and edits a row;
  - an object Search that offers only the kinds the engine has.

- **Configuration storage features without a configuration storage.** On PostgreSQL, SQL Server
  and SQLite servers, bookmarks (private and shared), saved preferences, the query history kept on
  the server, central columns, column transformations (display and input), tracking and two-factor
  authentication are kept in BetterMyAdmin's own store (`DataDir/local-metadata.sqlite`), per
  login and server; nothing is created in the database server. Tracking records the statements
  BetterMyAdmin runs: changes of rows everywhere, and on PostgreSQL also the statements of the SQL
  page and the object forms. See "Bookmarks, preferences and tracking" in the documentation.

- **New tools on PostgreSQL.**
  - Copy a table (structure, data or both, into another schema or database) and copy a database
    (`CREATE DATABASE … TEMPLATE`, or through the dump while the source is in use); rename a
    database. BetterMyAdmin's own idle connections no longer block a rename, drop or copy.
  - A date and time picker in the insert, edit and search forms (date, time, timestamp with and
    without time zone, and an interval builder).
  - `bytea` values: upload a file into a value in the insert form and the grid, download a value
    from the grid and the value viewer; `bytea` cells are editable.
  - Zoom search (two columns plotted, a point opens its row) and Find and Replace (literal or
    regular expression, with a preview).
  - The normalization wizard (1NF, 2NF, 3NF): each step shows its SQL and runs all or nothing.
  - Live monitor charts (connections, transactions, cache hits, rows, locks, temporary files, WAL,
    checkpoints, replication) and fifteen PostgreSQL advisor rules, each with its justification.

- **More export and import formats.** Export offers JSON, XML, YAML, LaTeX, MediaWiki, Texy,
  HTML for Word, ODS, ODT, PDF, CSV for Excel, a JavaScript module and TOON on every engine that
  exports (MySQL, MariaDB, PostgreSQL). Import reads ODS, phpMyAdmin XML and MediaWiki tables on
  every engine that can insert rows.

- **The agent API and the MCP server now serve PostgreSQL, SQL Server and SQLite**, not only
  MySQL and MariaDB.
  - An agent signs in as its own database user (a PostgreSQL role, a SQL Server login), and that
    user's grants decide what it sees and changes. The login rules and the failed-login limiter
    apply as before. No shared account is used. On SQLite, the access rules decide per person:
    the user `login_server` checked, the person a sign-on module's `agentCredentials` returns
    (`person: {email, groups}`), or the configured single user.
  - Schemas: a `list_schemas` tool, and a `schema` argument on `list_tables`, `describe_table`,
    `query` and `explain` (`/databases/<db>/schemas/<schema>/tables/…` in the JSON API).
  - `describe_table` on these servers returns columns, the primary key, unique keys, indexes,
    foreign keys in both directions, check constraints and the `CREATE` statement.
  - Read-only queries: `read_only: true` (`"readOnly": true` in the JSON API) on PostgreSQL and
    SQLite. PostgreSQL runs the statement in a read-only transaction and SQLite with
    `query_only`, so the server refuses every change. MySQL, MariaDB and SQL Server have no
    read-only mode a statement cannot leave, so the option is refused there.
  - `explain` on PostgreSQL returns the plan as a tree, and with `analyze: true` runs the
    statement to measure it and rolls back what it changed. SQL Server and SQLite have no
    `explain` tool yet.
  - `GET /api/agent/v1/servers/<n>` says what a server has.
  - Nothing changes in the answers for MySQL and MariaDB servers, with one exception on every
    server: a request member or a tool argument the API does not know is now an error, where it
    used to be ignored.

### Changes

- **Agent API (breaking for API clients):** a request member or an MCP tool argument the API does
  not know is now refused with an error on every server, MySQL and MariaDB included, where it used
  to be ignored. A client can no longer believe it set an option the server never applied.
- **Imports of the new formats are not all-or-nothing.** ODS, XML and MediaWiki rows are inserted
  in batches of 500; the batches before a failing one stay inserted, as with phpMyAdmin.
- **Engine interface revision 5** (`docs/architecture/18-multi-engine.md`): a text search filter
  and the kinds a search takes, the statements a query changes, read-only statements, copying,
  monitor charts and advisor findings, Find and Replace, and normalization. Every member is
  optional.

### Fixes

- **PostgreSQL: renaming, dropping or copying a database is no longer blocked by BetterMyAdmin's
  own idle connections** to it; they are closed first.
- **A change set with a deeply nested body** is measured against `MaxUploadSize` as it arrived,
  instead of failing with an internal error (500).
- **The plan page and the query page sometimes opened empty** when a statement was handed to them
  (Explain SQL, a failed import's statement, the console drawer); the statement is now kept until
  the page is on the screen.

### Docs

- **PostgreSQL: the documentation now says what ships.** The PostgreSQL page, the README and the
  coverage notes said export and import, roles and privileges, the administration pages,
  extensions and the forms that create and alter objects were not built. They have shipped since
  1.2.0, and the page now describes them: the forms, User accounts and Privileges, Status,
  Activity, Configuration, Operations, query plans, Extensions, Export and Import. Its status
  section lists what PostgreSQL servers still lack.
- **Corrections to the 1.2.0 notes.** Sequences do have a form (their properties); the "Not yet"
  lists of the PostgreSQL entry are wrong for everything except the configuration storage
  features (bookmarks, saved preferences, two-factor authentication) and the agent API; and one
  "Not yet" sentence is cut off.
- **Corrections to the 1.3.0 notes.** SQL Server and SQLite servers also have Search, a read-only
  Designer (saved pages, SVG and PNG), Recent and Favorites, and CSV and JSON of query results.
  Not built on them yet besides what the notes list: query plans, executing a procedure from a
  form, sequences and the spatial types (SQL Server); dropping, renaming and emptying tables,
  maintenance from the pages and the user's Settings pages (SQLite); searching the data of a whole
  database and bookmarks (both).
- **SQLite needs Node.js 22.16 or later**, the other engines 22.5; the 1.3.0 container image
  carries SQLite 3.53.4 (Node.js 22.23.4), not 3.54 as the SQLite page said.

## 1.3.0 (2026-12-13)

### New

- **SQL Server servers (experimental).** A server whose `engine` is `mssql` is a Microsoft SQL
  Server, next to MySQL, MariaDB, PostgreSQL and SQLite servers in the same installation
  (`BMA_ENGINES` takes `mssql` in the container image). SQL Server 2017, 2019, 2022 and 2025 are
  tested; the catalogue queries keep to SQL Server 2012, so 2012 to 2016 are expected to work and
  are not tested, and an older server is refused at login.
  - Login: SQL Server logins (user and password) with the four authentication modes. Windows,
    Kerberos and Microsoft Entra sign-in and Always Encrypted are not supported; the driver's
    Azure packages are replaced by stubs and never installed. The `signon` helper does not create
    SQL Server logins.
  - Connections are encrypted and the certificate verified by default: `encrypt` (`mandatory`,
    `strict` for TDS 8, `optional`), `trust_server_certificate` for a self-signed certificate,
    `host_name_in_certificate`, `ssl_ca`. Other new directives: `default_database`,
    `show_system_objects`; `application_name` applies too.
  - Pages: the navigation tree (databases, schemas, tables, views, procedures, functions,
    triggers, synonyms, user-defined types; a synonym of a table or view is browsed as its
    target); Structure with identity, computed and `rowversion` columns, keys, indexes, foreign
    keys and triggers; Definition (`CREATE` statements of tables, views, routines, triggers, types
    and synonyms); Browse with filters, sorting and paging.
  - Editing: the grid, the insert form and delete, where the login has the permission and the
    database is not read-only; views are browse-only. A table without a key is edited by the
    values of its columns, matched exactly (case and trailing spaces count), one row at a time.
    An identity column is left to the server unless its tick is set to give a value
    (`SET IDENTITY_INSERT`). On a table with a `rowversion` column a change applies only to the
    version that was read: a row changed meanwhile is refused, and the grid offers to reload it
    or to save anyway. Changes work on tables with triggers.
  - SQL page: T-SQL highlighting and completion (schema-qualified); a script is cut at `GO` lines
    as sqlcmd does, `GO n` runs a batch n times; each batch shows every result set in a grid of
    its own under **Results**, and under **Messages** the row counts, `PRINT` output and each
    error with its `Msg …, Level …, State …, Line …` heading, marked on its line in the editor. A
    script goes on after a failed batch unless *Continue after an error* is unticked. A tab keeps
    its own connection (transaction, `SET` options, temporary tables); **Stop** cancels the batch
    and keeps the connection.
  - Not yet: export and import, editing a result of the SQL page, accounts and permissions,
    administration pages, the forms that create and alter objects, the agent API. The
    documentation has a page: "SQL Server (experimental)".

- **SQLite databases (experimental).** A server whose `engine` is `sqlite` is a set of SQLite
  files on the machine BetterMyAdmin runs on, opened with the SQLite that Node.js carries (nothing
  else to install).
  - Files: only those the configuration names, as `sqlite_files` (one file each) and
    `sqlite_directories` (every file with a listed extension, optionally recursive). The browser
    names a database, never a path; paths are resolved again on every open, and `..`, links out
    of a directory, special files, `ATTACH` of anything but a database of the same server,
    `VACUUM INTO`, the directory `PRAGMA`s and loading extensions are refused. Other new
    directives: `busy_timeout`, `foreign_keys`, `double_quoted_strings`, `show_system_objects`.
  - Who may open it: SQLite has no logins, so the server refuses to start unless its login names
    a person: `signon` (the person's e-mail address or subject, with their sign-on groups);
    `cookie` or `http` with the new `login_server`, the server with accounts (MySQL, PostgreSQL,
    SQL Server) that checks the name and password; or `config` with the new `single_user: true`
    for a one-person installation.
  - What they may do: each file or directory entry takes `allow: { open, write }`, each a list of
    `*`, `group:<name>`, e-mail addresses or user names. Files are **read-only by default**:
    writing needs `read_only: false` and a `write` grant. An entry that names neither list's
    person is hidden from them (not listed, "not found" when typed). When a file is covered by
    several entries **the most specific one decides**: a file entry over a directory, a deeper
    directory over a shallower one, whichever name or `ATTACH` reaches it; two entries for the same
    path are a configuration error. The rules are checked on the server on every request, kept
    connections are never shared between people, and a file the person may not write is opened
    read-only by SQLite itself.
  - Pages: Structure with declared type and affinity, `STRICT` and `WITHOUT ROWID` tables,
    generated columns, keys, partial and expression indexes, foreign keys and triggers;
    Definition (the stored `CREATE` statements); an Info tab with the file's path, size, page
    size and counts, journal mode, encoding, `user_version`, `application_id` and auto-vacuum;
    views and virtual tables are browse-only.
  - Editing: the grid, the insert form and delete on files the person may write. A value whose
    storage class is not the one its column's type makes is marked with its class, and the
    editor's **Store as** chooses the class written.
  - SQL page: SQLite highlighting and completion (keywords, functions, `PRAGMA` names, the
    objects of the tab's own connection, attached databases included); a connection per tab;
    **Stop** works at any time, and says before and after that it ends the tab's connection.
  - Container image: `BMA_SQLITE_DIRECTORY` adds a server over a mounted directory, with
    `BMA_SQLITE_AUTH` (required), `BMA_SQLITE_LOGIN_SERVER`, `BMA_SQLITE_SINGLE_USER`,
    `BMA_SQLITE_WRITABLE`, `BMA_SQLITE_RECURSIVE` and `BMA_SQLITE_LABEL`.
  - Not yet: import and export, uploading and downloading files, editing a result of the SQL
    page, the forms that create and alter objects. The documentation has a page:
    "SQLite (experimental)".

### Changes

- **A lock that was not given in time is "busy".** On PostgreSQL servers and on MySQL and MariaDB
  servers with `neutral_api`, a lock wait that ran out (`lock_timeout` or `NOWAIT`, PostgreSQL
  55P03; MySQL 1205 and 3572) is now the error kind `busy`, HTTP 503: nothing was done and the
  same request can be repeated. Before, PostgreSQL answered it as `conflict` (409) and MySQL as
  `timeout` (504) for 1205 and a plain error (400) for 3572. The SQL page says the database is
  busy and offers **Try again**.
- **Errors carry the line of the script.** On the engine-neutral API the error envelope has the
  line within the statement that failed where the server names one (MySQL and MariaDB with
  `neutral_api` now too), and the SQL page marks it in the editor.
- **Completion on the tab's own connection.** On the SQL page of an engine-neutral server,
  completion asks the tab's connection when it is idle, so temporary tables made in that tab are
  offered.
- The engine interface is at revision 4 (units of execution with messages, record versions,
  identity on request, synonyms, engines without accounts, list settings, value tags); the
  details are in `docs/architecture/18-multi-engine.md`.

### Fixes

- **PostgreSQL: a column of a type made after sign-in.** A column whose domain, enum or other
  type was created after the first table was opened was treated as a value of unknown type until
  the next sign-in. The type is now looked up when it is first seen.

## 1.2.0 (2026-12-12)

### New

- **PostGIS on PostgreSQL servers.** In a database with the `postgis` extension, `geometry` and
  `geography` values are read and edited as text with their reference system
  (`SRID=4326;POINT(1 2)`) and are stored unchanged, including Z, M, curves and collections.
  Browse and query results have "Visualize GIS data": the values of the rows shown as a drawing
  or on OpenStreetMap; values in other reference systems are converted to EPSG:4326 for the
  drawing only. The insert form opens the geometry editor for two-dimensional points, lines and
  polygons and writes in the column's reference system. Filters offer intersects, within,
  contains, within a distance and bounding-box operators.
  A grid cell of a spatial column opens the geometry editor too, a spatial column of an empty
  table is typed in the grid, and `raster` and `topogeometry` columns are shown read-only with
  the reason. Tables and query results export as GeoJSON (RFC 7946): coordinates converted to
  WGS 84 for the file only, values without a reference system written as stored with a warning
  in the file.

- **PostgreSQL servers (experimental).** A server whose `engine` is `postgresql` is a PostgreSQL
  server, next to MySQL and MariaDB servers in the same installation (`BMA_ENGINE` / `BMA_ENGINES`
  in the container image). PostgreSQL 15 to 19 are supported.
  - Pages: the navigation tree (databases, schemas, objects grouped by kind, search, keyboard
    use); server, database and schema pages; Structure (columns, indexes, foreign keys, checks,
    triggers, partitions, inheritance) and Definition (`CREATE` statements written by
    BetterMyAdmin and compared with `pg_dump`'s output in the tests; `pg_dump` is not needed);
    Browse with filters, sorting and paging in the address, exact or estimated row counts, and
    editing rows with or without a key, with a preview of the SQL; Insert; Search.
  - SQL page: PostgreSQL highlighting and completion, a result per statement, error positions
    marked in the editor, a connection per tab with the transaction state and Commit / Rollback,
    Stop, paged and sortable results, saving a result as CSV or JSON, a history kept in the
    browser.
  - Object pages for sequences, functions and procedures (with a form that builds the call) and
    types.
  - Designer: tables, views, materialized views, constraints, indexes, triggers, rules, policies,
    functions, procedures and types are created, changed and dropped through forms. A table's
    form is a page under its Structure tab (columns as a grid; Change, Drop and Add column on the
    Structure page open it on that column) and asks before unsaved changes are left. Foreign keys
    pick their columns and the referenced table from the catalogue; primary, unique and check
    constraints, index keys (order, NULLS FIRST / LAST) and function arguments, result, language
    and volatility have fields of their own, with "Edit as SQL" always available and used
    automatically for a definition the fields cannot express exactly. Every change shows its
    statements first, each marked with what it costs (rewrites the table, long lock,
    destructive); a destructive one waits for a tick. A partition key is shown and cannot be
    changed after the table is created. Sequences have no form yet.
  - The four authentication modes; the server selector switches between MySQL and PostgreSQL
    servers and names the engine when both are configured. A role needs no superuser rights.
  - Not yet: export and import, roles and privileges, administration pages, extensions, the configuration storage features (bookmarks, saved
  - Designer on a database and on a schema: tables with their columns and keys, foreign keys as
    lines (several columns, across schemas), arranging tables by their references, zoom, a foreign
    key made by connecting two columns or removed, with the SQL shown before it runs, pages saved
    per account, and the diagram as SVG or PNG.
  - Not yet: export and import, roles and privileges, administration pages, extensions, creating
    and altering objects through forms, the configuration storage features (bookmarks, saved
    preferences, two-factor authentication), the agent API.
  - New directives for PostgreSQL servers: `maintenance_db`, `ssl_mode`, `application_name`,
    `show_system_schemas`, `show_inaccessible`. The tree, search and completion list what the
    signed-in role can use. `AllowRoot: false` refuses `postgres` and every superuser.
  - Nothing changes for MySQL and MariaDB servers. The documentation has a page:
    "PostgreSQL (experimental)".
  - Compare: a tab of a database and of a schema compares it with another one, on the same or
    another PostgreSQL server, and writes the script that makes it alike, with what each statement
    costs. Statements that lose data are left out until ticked. The script is copied, downloaded
    or opened on the query page; the page runs nothing.
  - Replication page: publications, subscriptions and replication slots are created, changed and
    dropped there, each after its statements are shown. A subscription's connection string is
    never shown.
  - The tree lists the kinds few databases have under "More objects", only where there are any:
    foreign data wrappers, foreign servers, user mappings, casts, languages, access methods,
    transforms, publications and event triggers of a database; collations, operators, operator
    classes and families, text search objects, extended statistics and conversions of a schema.
    Each opens a list with the definition, dependencies and Drop.
  - Export at server level: "Roles and tablespaces" writes what `pg_dumpall --globals-only`
    writes, plus the settings a role has in one database. A role that may not read password
    hashes gets the script without them and is told so.
  - Listing a schema, searching and completion are faster on databases with many objects.
  - Grants on many objects at once: a mode of a schema's Privileges page grants or revokes the
    same privileges for the same accounts on a selection of its objects, or on whole kinds
    (`ALL TABLES IN SCHEMA`), offering the privileges every selected kind shares, with a
    preview, in one transaction.
  - Jobs: where `pg_cron` is installed, a Jobs tab lists the scheduled jobs and their run
    history, and schedules, edits and unschedules jobs with a preview; passwords in commands
    and messages are never shown.
- **The engine-neutral API on MySQL and MariaDB (experimental, off by default).** The new server
  directive `neutral_api` makes the API that serves PostgreSQL servers answer for a MySQL or MariaDB
  server too: the tree, table descriptions, rows with filters, editing rows, SQL scripts with
  per-statement results, error positions and cancel, and `SHOW CREATE` definitions. It uses the
  connections of the login the server already has. Without the directive nothing changes for a
  MySQL or MariaDB server.
- **Single sign-on helper.** A `SignonPage` module (and a `SignonScript` function) receives a
  `signon` helper that identifies the person, derives their database login and creates it, on MySQL,
  MariaDB or PostgreSQL. The module only says which parts to use.
  - Identity sources: OpenID Connect (authorisation code with PKCE, checked ID token; the
    recommended one), Cloudflare Access, the headers of NetBird's reverse proxy, and any trusted
    header pair. Several can be asked in order, for a move from one to another. Header sources
    require the list of the proxy's addresses.
  - Login policies: `hmac` for new installations, `legacy` for logins made by the `phpmyadmin-sso`
    image, which keep working.
  - An optional access gate decides whether an identity may sign on to a server and until when; the
    sign-on ends at that time. Ready-made gates (`allowGroups`, `allowEmailDomains`, `allowClients`,
    `allOf`, `anyOf`) and `httpGate`, which asks a service of yours and fails closed. Answers are
    remembered for `gateCacheMs` (30 seconds by default). A list admits its members only: a list
    of groups or domains refuses machine clients and a list of clients refuses people, unless told
    otherwise (`services`, `people`, `sources`). A bearer token is a machine client's only when it
    carries the provider's mark of the client credentials grant.
  - The sign-on page can offer the password form next to the provider (`signon.page`, `?form`,
    `?sso`), with several sources logging out leads to the log-out page of the one that identified
    the person, and
    `signon.identify` tells a module who is asking without signing them on. Signing keys of a
    provider that rotates them are fetched again when an unknown key is seen.
  - Servers of different engines can share one sign-on page (`?server=N`). Existing `SignonPage`
    modules and the `SignonSession` cookie are unchanged.
  - Examples: `apps/server/examples/signon-oidc.mjs`, `signon-cloudflare.mjs`, `signon-netbird.mjs`.

## 1.1.0 (2026-12-09)
### New

- **Knowledge graph export.** A new Knowledge graph tab on every database (after Diagram, and linked
  from it) exports the database as an ontology or a knowledge graph. Tables become classes or node
  labels, rows become nodes, and foreign keys (and internal relations) become links between them.
  Choose the tables, look at a preview, download the file.
  - RDF and ontologies, after the W3C Direct Mapping: an OWL ontology or RDF Schema with or without
    the rows, SHACL shapes, and an R2RML mapping that produces the same graph from the live
    database. Written as Turtle, N-Triples, RDF/XML or JSON-LD.
  - Property graphs: a Cypher script for Neo4j 5, Memgraph or any openCypher database, GraphML,
    GEXF, CSV files for `neo4j-admin` bulk import (one ZIP), JSON Graph Format, Cytoscape.js JSON
    and a Graphviz DOT drawing of the schema. Junction tables can be written as edges.
  - Semantic models: an Apache Ossie semantic model (the format formerly called Open Semantic
    Interchange, OSI) as YAML or JSON, in the released version 0.1.1 or the 0.3.0.dev0 draft. Tables
    become datasets with their keys, columns fields, foreign keys relationships. A database holds
    no metrics, so the file has none.
  - The export only reads. It runs in one read-only transaction, so rows and links describe the
    same moment, and it is streamed, so a large database does not have to fit in memory. It shows
    only what your MySQL account can see.
  - phpMyAdmin has no such export: the Export tab is unchanged.
- **Suggested relations.** Relations that are not declared as foreign keys are found by fixed
  rules, from three kinds of evidence: the joins of the statements the server has recorded (and
  your SQL history and bookmarks), the names and types of the columns, and a bounded check of the
  values. Each suggestion shows its confidence and the numbers behind it.
  - On the Knowledge graph tab, high and medium confidence come ticked and low confidence does
    not. "Use selected" saves them as internal relations and uses them in the export; a relation
    that cannot be saved is written into that export only and marked as inferred.
  - On a table's Relation view, the suggestions of that table appear below the form: save them as
    internal relations, or create a foreign key one at a time after its statement is shown. A
    foreign key is offered only when it can work, and never created without that click.
  - The suggestions are kept per user and shown at once. Opening a database refreshes them in the
    background when they are older than `SuggestRelationsInterval` (one day by default), on your
    own connection. `KnowledgeGraphAutoRelations` (off by default) writes the high-confidence ones
    into every export.

### Fixes

- Edit inline on a query card now opens its editor on every page, not only the SQL tab
  (Guru Sharan Kumar Ram).
- Settings: the first day of the calendar defaults to Sunday as a real choice (7; Monday to Sunday
  are 1 to 7, and 0 in a configuration file still means Sunday). Saving the Features tab no longer
  changes it to Monday without being asked.
- Settings → Manage → Import follows phpMyAdmin again, which repaired its own import: every value
  of the file is checked like a posted form value, a file with a bad value shows the list of
  errors with "Do you want to import remaining settings?", and "Merge with current configuration"
  keeps what is stored. Lists that start with an empty first value (the image link transformation
  options) are imported as one value.
- A stored empty "Show only listed databases" list means no restriction, as in phpMyAdmin. (Since
  this sync a Features save stores that empty list, like phpMyAdmin does; without this fix it hid
  every database.)
- A stored "Login cookie validity" preference below 1 second (empty, 0, negative or not a number)
  is ignored, and the configured validity stays in force.

### Upstream

- Synced to phpMyAdmin c247c1e1f0 (36 commits):
  - ported from phpMyAdmin 0f02110dc7 by Kamil Tekiela: a select's imported value is cast before it
    is validated (Settings import works again);
  - ported from phpMyAdmin ef6208cdf8 by Kamil Tekiela: an import checks every form, also after one
    failed;
  - ported from phpMyAdmin e6b1fbe449 by Kamil Tekiela: `FirstDayOfCalendar` is 1 to 7, default 7;
  - ported from phpMyAdmin 1a41a4d3fa by Kamil Tekiela: lists that start with null and empty lists
    are single values of the flat configuration;
  - translations: Tamil (4fe680c9a3, Rajkumar Ramadoss), Portuguese (Brazil) (3fe27da6fb,
    Maurício Meneghini Fauth) and the catalogue refresh (4a558fcb7c, phpMyAdmin bot);
  - not applicable: the form class refactors, type hints and docblocks, Composer and Yarn updates
    (the SQL parser and the knowledge base are unchanged), test-only commits, and the commits of
    phpMyAdmin's 5.2 branch (its translations, the PHP deprecation handling). See
    `tools/upstream/ledger.json`.
- Synced to phpMyAdmin 88c93628a4 (6 commits):
  - ported from phpMyAdmin 1b77c0f998 by Lazizbek Ergashev: an invalid `LoginCookieValidity` in the
    stored user preferences is ignored;
  - ported from phpMyAdmin 6910bef4b7 by Maurício Meneghini Fauth: Tajik (tg) is in the language
    table;
  - translations: the new Tajik catalogue (fdfd7f0033 and 5c4add3c50, ibragimov). It is at the
    start of its translation, so like phpMyAdmin we do not offer it yet;
  - not applicable: the static analysis baseline (32d5c8f09a) and the change log entry of
    phpMyAdmin's 5.2 branch (ec97963ae4).
- The replication comparison (nightly) no longer fails on phpMyAdmin's `SET NAMES utf8mb4` of its
  auxiliary connection; the test was wrong, not the behaviour.

## 1.0.37 (2026-12-03)

### Translations

- Updated by phpMyAdmin's translators: Spanish (Salvador Peña), Hebrew (Yaron Shahrabani), Turkish
  (Burak Yavuz), Ukrainian (Hotripak), French (kjo-sdds), Dutch (dingo thirteen), Tamil (Rajkumar
  Ramadoss) and Polish (Miłosz Kuc).
- The import messages added in 1.0.35 ("The file is not valid in the character set …" and "The
  server does not support the character set …") are now translated in Spanish, French, Dutch,
  Tamil, Turkish and Ukrainian, and the second one in Hebrew too.

### Upstream

- Synced to phpMyAdmin 9e2178b1bb (18 commits). Ported:
  - translations: ported from phpMyAdmin 3dcbf56d63 by Salvador Peña, f4e9df5f59 by Yaron
    Shahrabani, 997302acea by Burak Yavuz, 4dbc44125d by Hotripak, c8ebda9108 by kjo-sdds,
    9c3f283c38 by dingo thirteen, ab90ce5a52 by Rajkumar Ramadoss and 9e2178b1bb by Miłosz Kuc;
    the message template refresh 9f68dbbd04 by the phpMyAdmin bot.
- Nothing to change here for the other 9: the two-factor dependency injection (9b3a29b398 by
  Maurício Meneghini Fauth), a refactor of the "just browsing" check that gives the same result
  for every query (ebeac1f433 by Kamil Tekiela), redundant casts in the export code (097421b2fc
  by Kamil Tekiela), and PHP tooling, dependency and test-only changes (see
  `tools/upstream/ledger.json`).

## 1.0.36 (2026-11-27)

### Licence and credits

- BetterMyAdmin is now declared GPL-2.0-only, the licence phpMyAdmin is released under (it was
  marked "version 2 or later", which a work derived from phpMyAdmin cannot offer).
- New `NOTICE` file crediting phpMyAdmin's authors, translators and contributors, with what comes
  from phpMyAdmin and from other projects, and the names of the phpMyAdmin contributors whose
  changes have been ported (kept up to date from the upstream ledger). The Docker image now
  includes `NOTICE` and `LICENSE`, so the License page now works in the Docker image too.
- Translations keep the translators' notices from the top of each phpMyAdmin catalogue.
- Two Apache-2.0 packages, which cannot be combined with GPL v2 code, are gone from the app: the
  button styles are built in-house, and the 64-bit integer reader that the MySQL driver uses is
  BetterMyAdmin's own. Nothing changes for users; BIGINT values read exactly as before.

## 1.0.35 (2026-11-27)

### Fixes

- Home page: the "Server connection collation" list shows the collation the connection really
  uses (the one chosen there, or the configured default), instead of always utf8mb4_general_ci.
- Import, "Character set of the file": a file that is not valid in the chosen character set now
  stops with "The file is not valid in the character set …" instead of a generic error. A
  character set the server cannot use stops with "The server does not support the character
  set …", and the connection's collation is restored correctly afterwards.
- Import and export: the character set lists offer only the sets that can actually be converted
  (iso-8859-12, x-user-defined and ks_c_5601-1987 are gone with the default settings).

### Upstream

- Synced to phpMyAdmin 8d3a2d5dde (15 commits): the connection character set and import charset
  fixes above, Czech, French and Swedish translations, and refactors that need no change here
  (see `tools/upstream/ledger.json`).

## 1.0.34 (2026-11-26)

### Security

- Web server: request paths with a backslash or an encoded path separator can no longer reach files
  or routes they should not (the static file server decoded some paths twice, and treated a
  backslash as a folder separator); route middleware can no longer be skipped through mounted or
  wildcard routes; the CSRF check now also covers hyperlink-auditing requests; form validation
  is no longer skipped for multipart requests; a closing tag split across a CSS template is
  escaped (hono 4.13.18, @hono/node-server 2.1.7).
- MySQL connection: a server can no longer downgrade the login to the clear-text password plugin
  and so see the password, and a compressed reply can no longer be inflated without limit to
  exhaust memory (mysql2 3.24.6).
- Request validation: an oversized list in a request can no longer exhaust memory while it is
  checked (zod 4.6.7).
- Pages whose names stay the same between releases (index.html, theme-init.js) are always
  revalidated, so a browser never keeps an older page after an upgrade.
- Build and test tooling updated: vite 6.4.6, vitest 4.1.12, rollup 4.68.2, Playwright 1.65.0,
  turbo 2.11.11 (dev and build only; nothing of them ships in the image).

### Fixes

- A notice shown right after the previous one went away (for example "Dropping Primary Key/Index"
  just after "Dropping column") could vanish at once instead of staying until its request ended.

## 1.0.33 (2026-11-24)

### Fixes

- Browse: text with two or more spaces in a row, or with line breaks, is shown exactly as stored.
  The cells used to hold no-break spaces and line-break tags, so copying a value out of the grid
  gave different text from what is in the database. (Editing a cell always used the stored value.)
- SQL API: an empty delimiter is now accepted for an ordinary query (the whole text then runs as
  one query); only "Rollback when finished" needs one. The SQL tab still asks for a delimiter.

### Upstream

- Synced to phpMyAdmin 5add5a93ad (22 commits): the two fixes above, the monitor chart's log
  analysis range taken from its last time tick, Spanish, Russian, Turkish and Ukrainian
  translations and a po refresh. The rest are refactors, Psalm and test changes that need nothing
  here (see `tools/upstream/ledger.json`).

## 1.0.32 (2026-11-21)

### Fixes

- SQL tab: with the Delimiter box empty, Ctrl+Enter now stops at the same "Please fill out this
  field" check as Go, instead of posting the query and getting "Invalid request." back. On a phone,
  where the box is folded under Options, a tap on Go opens the options and puts the cursor in the
  box at once, rather than needing a second tap to show why nothing ran.

## 1.0.31 (2026-11-21)

### Fixes

- Messages with a count now use the plural form in German, French, Spanish, Italian and the other
  languages with two forms: "3 Datensätze betroffen." instead of "3 Datensatz betroffen."
  (phpmyadmin/motranslator 6.0.2).
- SQL tab: the **Delimiter** field can no longer be left empty; Go asks for a value (on a phone the
  folded options open to show it).
- ESRI shape file import: a damaged or truncated `.shp` file is refused with "Failed to parse
  record." instead of importing made-up coordinates.
- SQL parsing (phpmyadmin/sql-parser 6.0.2): MariaDB `/*M! … */` comments are recognised, `UUID`,
  `INET4` and `INET6` are column types on MariaDB, and `EXPLAIN FOR CONNECTION` without a numeric
  id is reported as an error.

### Upstream

- Synced to phpMyAdmin 291fcadb42 (24 commits): the required SQL delimiter, the navigation panel
  laid out with CSS (BetterMyAdmin's layout already worked this way), the IniReader refactor,
  sql-parser 6.0.2, motranslator 6.0.2 and shapefile 4.0.2, and Czech, English (UK), French,
  Turkish, Ukrainian, Spanish and Russian translations. Details per commit in
  `tools/upstream/ledger.json`.

## 1.0.30 (2026-11-14)

### Fixes

- Collation names are described correctly for MariaDB's `uca1400` collations with a language
  (`utf8mb4_uca1400_swedish_ai_ci` is "Swedish (UCA 14.0.0), …", not "Unicode") and for MySQL 8's
  Bosnian, Galician, Mongolian, Norwegian, Serbian and Czech collations, scripts included
  ("Serbian (Latin) (UCA 9.0.0), …").
- Editing a trigger or an event that was dropped or renamed meanwhile says "Trigger not found." /
  "Event not found." and changes nothing.
- Export with **Save on server**: when the dump fails (for example a crashed table), the error is
  shown instead of "Dump has been saved to file".
- A remembered sort order is kept only while every column it sorts on still exists in the table;
  a saved column order that no longer fits the table is discarded instead of being applied.
- A view whose definition is broken is still recognised as an existing table when opened.

### Upstream

- Synced to phpMyAdmin f4aeb7801c (41 commits): the collation description rewrite, trigger and
  event editor fixes, export failure reporting, the table UI preferences value object, Dutch,
  Turkish, Ukrainian, Czech, Brazilian Portuguese, Spanish and French translations, and dependency
  updates (no sql-parser change). Details per commit in `tools/upstream/ledger.json`.

## 1.0.29 (2026-11-11)

### Fixes

- The first change of a dropdown on a form that warns about unsaved changes (Table search, Find
  and replace, SQL, the column editor, Database search) snapped back to its old value; only the
  second change stuck. It is now kept the first time (#2).

## 1.0.28 (2026-11-11)

### Upstream

- Synced to phpMyAdmin f2beb4ceee (5 commits): Czech, Brazilian Portuguese, Spanish and French
  translations and a po refresh. No behaviour changes.

## 1.0.27 (2026-11-04)

### Upstream

- Synced to phpMyAdmin 6f240a8f64 (11 commits): Spanish and Uyghur translations. The token-mismatch
  route reset, the export `maxsize` fix and the Psalm 7 update need no change here (see
  `tools/upstream/ledger.json`).

## 1.0.26 (2026-11-02)

### Fixes

- ER diagram: Export as PNG failed on iPhone and iPad for a large database ("Error: png"). iOS
  Safari draws at most 16.7 million pixels on a canvas; the image is now sized for the device and,
  should a browser still refuse, made again smaller. If no size works the message says so and
  points to Export as SVG.

## 1.0.25 (2026-11-02)

### Fixes

- Phone layout: the SQL editor's text is 16px, so iOS Safari no longer zooms the page in when you
  tap it (the zoom pushed the editor past the screen and Go out of view). The on-screen keyboard
  is measured against the page's own height, which a zoom does not change.
- Phone layout: a cleaner top bar in every theme. It is one 52px row with the menu button centred.
  The breadcrumb no longer scrolls or cuts words: inside a database it shows the database, and on a
  table a two-line title (the database small above the table name); long names end in "…". The
  four page buttons (search, user, settings, top) are alike, borderless 40px buttons. The Native
  theme's capsule is padded.

## 1.0.24 (2026-11-02)

### Fixes

- Phone layout: the on-screen keyboard no longer covers Go, Save and the other buttons pinned to the
  bottom of the screen. The SQL page's Go bar, the cell editor and every other dialog, the
  confirmation sheet and the full-screen console move up above the keyboard while it is open
  (iOS Safari and Android Chrome lay the keyboard over the page; Android is also asked to resize
  the page instead).

## 1.0.23 (2026-11-02)

### New

- Phone layout: editing a cell is one tap. The value opens in a full-screen editor with a large
  text area (Enter makes a new line), the NULL box, date picker or value list below it, and
  Cancel / Save at the bottom. A long press still edits; desktop editing is unchanged.

### Fixes

- Phone layout with the Native theme: the open tab menu's items overlapped (Native's 22px desktop
  tab strip outranked the phone grid). The grid now keeps its own sizes in every theme.
- Phone layout: the Table structure / Relation view pills are 40px tall, in every theme.
- Phone layout: on the database and table Structure pages, the table name column that stays in view
  while the list scrolls sideways was see-through in the Native theme (its odd rows have no
  background), so checkboxes and action icons showed under the names. It is solid in every theme.

## 1.0.22 (2026-11-02)

### New

- **Phone layout.** Every page now fits a phone screen (767px wide or less); desktop is unchanged,
  checked pixel by pixel against the previous release on 27 pages.
  - The top bar is one line, with the breadcrumb scrolling sideways. The navigation panel is a
    drawer: the menu button, a swipe, Escape or a tap outside closes it, and so does picking a table.
  - The tab menu folds into a button naming the current tab. Dialogs and the command palette open
    full screen, and the console opens full screen from its strip.
  - Wide tables (browse results, structure, variables, processes, binlog and others) scroll in their
    own box rather than the page. User accounts are shown as cards, and privilege lists as rows.
  - SQL page: the Go button stays at the bottom of the screen while you write a query, and the
    delimiter and query options fold under an Options button.
  - Forms put labels above full-width fields. Touch targets are at least 40px, and fields use 16px
    text so iOS doesn't zoom in.
  - Status, monitor and dashboard charts stack in one column. The Designer pans in its own box, with
    pinch zoom and zoom buttons. The ER diagram fits the phone's screen on load.

## 1.0.21 (2026-11-01)

### Fixes

- Slow queries: times under a millisecond read "821.14 m ms". They now read "821.14 µs", and
  longer times read in ms or s.

## 1.0.20 (2026-11-01)

### New

These are BetterMyAdmin additions: phpMyAdmin has no equivalent, and its own pages are unchanged.

- **Query tabs on the SQL page.** Several queries side by side, each with its own results. Tabs
  can be renamed (double-click or F2) and closed (×, middle-click or Delete). Closing a tab with an
  unrun query asks first. Tabs and their queries are kept across reloads, per server, database or
  table. With a single tab the page looks as before, plus a "New tab" button. Shortcuts:
  Ctrl+Alt+T and Ctrl+Alt+W.
- **Command palette.** Ctrl+Shift+P (Cmd+Shift+P on macOS) or the search button in the top bar.
  It lists recent tables, the tabs of the current page, databases and tables (searched on the
  server for large servers), settings, themes, the console and log out. Typing `db.table`
  narrows the search to one database.
- **ER diagram.** A new Diagram tab for each database, after Designer. It lays out every table
  and view with its columns, and draws the foreign keys and the configuration storage's
  relations. You can pan and zoom, search, collapse tables, click through to a table's
  structure, export to SVG or PNG, and switch to a list view. It handles databases with 100+
  tables.
- **Live dashboard.** Status → Dashboard: live cards for queries per second, connections,
  threads, buffer pool hit rate and usage, traffic, slow queries, table locks, temporary tables on
  disk and replication lag. Cards turn yellow or red near limits. The refresh rate is 2 to 30
  seconds, and polling pauses while the browser tab is hidden.
- **Slow queries.** Status → Slow queries: the statements that cost the most time, from
  performance_schema's digests or the slow query log. Each shows its full formatted text and an
  example with real values, and runs EXPLAIN on demand; nothing else runs automatically. When a
  source is off, the page explains how to enable it.

## 1.0.19 (2026-10-31)

### Fixes

- The console strip at the bottom of the window no longer covers the end of the navigation
  panel. With a long list of databases, the last one was hidden under it. The console now starts
  after the panel and its resizer, as in phpMyAdmin, and follows when the panel is resized or
  collapsed.

## 1.0.18 (2026-10-30)

### New

- An agent API and an MCP endpoint for AI agents and scripts, which don't need the web interface.
  They're off until `AgentApi` is enabled.
  - `/api/agent/v1/servers/<n>/…` returns plain JSON: databases, tables, a table's description,
    query and explain.
  - `…/mcp` is a Model Context Protocol server with the same operations as tools, so agents such
    as Claude Code can connect with a URL and headers.
  - Every request carries its own credentials, with no session or CSRF token:
    - `config` servers use the configured user.
    - `cookie` and `http` servers take HTTP Basic credentials.
    - `signon` servers use the sign-on module's new `agentCredentials` export.
  - Each request passes the same login rules as a login (AllowDeny, AllowRoot, AllowNoPassword
    and the failed-login limiter), then runs with that MySQL user's privileges.
  - Requests from other websites are refused.
  - See "AI agents and scripts" in the documentation.

## 1.0.17 (2026-10-29)

### Upstream

- Synced to phpMyAdmin 6016908886 (2026-10-28).
- The Routines, Triggers and Events page titles always show both the icon and the text, as the
  other page titles do. They used to follow `ActionLinksMode`, so with icons only the title text
  disappeared.
- Translations: Spanish and Indonesian updates.

## 1.0.16 (2026-10-27)

### Upstream

- Synced to phpMyAdmin c7bb2a19e5 (2026-10-26).
- `AllowDeny` rules: IPv4 CIDR ranges now compare every bit of the address. The mask used to skip
  the most significant bit, so `allow % from 10.0.0.0/8` also matched `138.0.0.0/8`, and the
  `localhost` shortcut also matched `255.0.0.0/8`. Invalid addresses never match.
- Database structure, CSV size estimate: carriage returns in values are counted the same way as
  line feeds.
- PDF export: the structure table puts each optional column (Links to, Comments, Media type) under
  its own title. Without relations, the comments used to end up under the wrong title. The Media
  type column now needs the browser transformation feature.
- Events, routines and triggers: when a statement fails, the error shows the query and the server
  error on separate lines. Adding an item no longer inserts an extra blank line.
- Translations: Turkish, Ukrainian, Korean and French updates, and the strings from 1.0.6 are now
  in the catalogues.

## 1.0.15 (2026-10-26)

### Security

- Zod 3.24.4 → 4.6.6. This fixes GHSA-mrhx-c7xc-m3w5, where validating an oversized request could
  exhaust memory. `pnpm audit --prod` now reports no known vulnerabilities.

### Changes

- No behaviour change is intended. The request and response schemas and the configuration
  validation accept and produce the same values as before. A differential run checked this by
  parsing the same inputs with Zod 3 and Zod 4: 2,526 cases across all 421 API schemas, and 6,110
  cases covering every configuration directive with valid and invalid values. The places where
  Zod 4 changed the result have been adjusted to match Zod 3 and are pinned by tests: `.required()`
  with defaults, optional `unknown` fields, defaults that are parsed, and a configuration error
  that was reported twice.

## 1.0.14 (2026-10-26)

### Security

- DOMPurify 3.4.16 → 3.4.17, which fixes three advisories. BetterMyAdmin doesn't use the options
  they affect. The release is now past the 14-day minimum release age.

## 1.0.13 (2026-10-25)

### Fixes

- MariaDB: JSON columns read as `[object Object]`. mysql2 3.24 (updated in 1.0.5) parses JSON
  columns even with type casting off, so values reached BetterMyAdmin as objects instead of the text
  the server sent. This broke the user accounts list on MariaDB, where a locked account showed as
  unlocked because the lock flag lives in the JSON column `mysql.global_priv.Priv`. Connections now
  set `jsonStrings`, so JSON values come through as text.

## 1.0.12 (2026-10-24)

### Changes

- SQL history: deleting rows from a result records the DELETE statements, not the browse query
  shown again afterwards (X59, like saved edits in 1.0.11). The console shows them too.

## 1.0.11 (2026-10-24)

### Changes

- SQL history: saving a row (Edit, Copy or Insert opened from a result) now records the INSERT or
  UPDATE that ran, so the statement is still there after a reload. phpMyAdmin records the browse
  query it redisplays afterwards; this difference is listed in the parity exceptions register as
  X59.

## 1.0.10 (2026-10-24)

### Fixes

- Console: browsing a table, grid edits, insert/edit, row deletes and the other page actions show
  their statements in the console again, as phpMyAdmin's console does with every AJAX response's
  query. "Show current browsing query" still hides them. These statements were already saved to the
  SQL history, but they only appeared in the console after a page reload.

## 1.0.9 (2026-10-24)

### Features

- PDF export and the PDF relational schema, as phpMyAdmin offers them with TCPDF:
  - the "PDF" export format (report title, structure and/or data);
  - the Designer's "Export schema" to PDF (colours, keys only, same width, orientation, paper size,
    grid, and a data dictionary with contents, bookmarks and links).

  A new package, `packages/pdf`, ports the parts of TCPDF these use onto pdf-lib and embeds DejaVu
  Sans, so non-Latin text prints.
- Documentation site at https://cb-sigma.github.io/better-myadmin/: phpMyAdmin's manual adapted to
  BetterMyAdmin, with the same sections and anchors. Every help link in the app points there.
- `bettermyadmin import-pma-config config.inc.php [-o file] [--force]` converts a phpMyAdmin
  configuration file to a BetterMyAdmin JSON file. The PHP is read, not run, and the result is
  validated.
- `SessionStore: 'redis'` (with `RedisUrl`) now works, so several instances can share their sessions.
  An unreachable Redis server or a wrong password stops the server at startup.
- Docker: every phpMyAdmin image variable has a `BMA_` name: `BMA_HOST`, `BMA_HOST_LABEL` (was
  `PMA_VERBOSE`), `BMA_STORAGE_DB` (was `PMA_PMADB`), `BMA_LISTEN_PORT` (was `APACHE_PORT`) and so on.
  Both names work, and the `BMA_` name wins when both are set. The full table is in the
  [docs](https://cb-sigma.github.io/better-myadmin/setup.html#docker-vars).
- Try it in a browser: an "Open in GitHub Codespaces" button starts the released image with a demo
  database (`.devcontainer`).
- PHP-only features are replaced (parity exception X57):
  - "Create PHP code" is now "Create JS code" (the query as JavaScript string literals);
  - the "PHP array" export is now a "JavaScript module" export;
  - "Save as PHP file" is removed from Settings › Export;
  - the product is called BetterMyAdmin throughout the UI.

### Fixes

- SQL history: every statement phpMyAdmin records is now recorded, not only queries from the SQL box.
  That covers table and column changes, inserts and edits, grid saves, operations, privileges and
  exports.
- `blowfish_secret`: no "longer than necessary" warning (X58). BetterMyAdmin derives its keys from
  the secret, so a longer secret is fine.
- Navigation tree: the fast filter box no longer overlaps the tree lines.
- Grid editor: the date and time picker keeps the UI font and its own styling, and the editing
  frame widens to show it.

## 1.0.8 (2026-10-24)

### Features

- Two new optional themes (parity exception X56), each with light and dark modes; pmahomme stays the
  default:
  - **Classic**: pmahomme refreshed in the style of GitHub's Primer. A navy breadcrumb bar, folder
    tabs joined to the page with a blue top accent, boxes with a light grey header, framed tables with
    row lines, flat buttons and 4px corners. Its dark mode is true black (AMOLED) with steel-blue
    accents.
  - **Native**: the look of a native database client such as TablePlus. System font, a centred
    breadcrumb capsule, segmented tabs, a compact monospace grid with quiet zebra rows, coloured tree
    icons and macOS-style push buttons. Its dark mode is true black (AMOLED) too.
- Modern theme: tighter spacing (22px tree rows, compact tabs, cards and tables), crisper 4-6px
  corners and lighter shadows, monospace grid data, a true-black (AMOLED) dark mode, and a muted
  slate blue in place of the bright link blue.

### Fixes

- Navigation tree: the connector lines and the +/− expand boxes of phpMyAdmin's tree are back in
  pmahomme, original, metro and bootstrap (and classic); they had been replaced by chevrons when the
  tree became a virtualized list. Modern keeps its chevrons and gains indent guides; native keeps
  plain chevrons.
- Grid editing in a short result (one row): the cell editor reached past the bottom of the table's
  scrolling frame, so its NULL checkbox and hint were cut off, and typing scrolled the frame so the
  sticky header slid over the row. The frame now grows to fit the editor.

## 1.0.7 (2026-10-24)

### Fixes

- Results grid: an empty box at the end of every table's header row. phpMyAdmin puts an empty
  header cell there (no body cell below it) that its themes draw invisibly; it now takes no room.
- The full / partial texts toggle in the grid's top-left corner shows its name ("Full texts" /
  "Partial texts") on hover, as in phpMyAdmin.

## 1.0.6 (2026-10-24)

### Upstream

- Synced to phpMyAdmin 6eba7ba9ad (2026-10-23).
- Hardcoded UI strings are translatable: multi-table query messages and labels, the index column
  count check, normalization placeholders, the zoom search help title, the database search
  caption; the copy failure alert is "Copying failed!" and the export privileges dialog opens
  titled "Loading…". Translations follow with phpMyAdmin's next catalogue update.
- `uca1400` collations (MariaDB's default) are described as "UCA 14.0.0" instead of "UCA 4.0.0".
- New translations (Hebrew, Turkish, Dutch, Ukrainian, Indonesian).

## 1.0.5 (2026-10-23)

### Security

- Node.js 22.23.4 in the Docker image and CI (the 2026-10-21 security release: Brotli decoder
  out-of-bounds write reachable through `fetch()`, TLS hostname-check bypasses, and more).
- Dependencies with known advisories updated within their major versions: hono 4.13.13,
  @hono/node-server 1.19.17, mysql2 3.24.5, dompurify 3.4.16, @xmldom/xmldom 0.8.15, yaml 2.9.1.
  Three DOMPurify advisories fixed in 3.4.17 remain (`SAFE_FOR_TEMPLATES`, `IN_PLACE` hooks,
  `PARSER_MEDIA_TYPE`: options BetterMyAdmin does not use); 3.4.17 is taken once it passes the
  14-day minimum release age.

### Fixes

- Modern theme, dark mode: the options of an open drop-down were unreadable (#1).

## 1.0.4 (2026-10-23)

### Fixes

- phpMyAdmin addresses (bookmarks, links): `index.php`, `index.php?route=/database/structure&db=…`
  and phpMyAdmin 4's `db_structure.php`, `tbl_sql.php`, `server_status.php`, … were treated as
  static files, so a `signon` or `http` server never authenticated the page load and users ended
  on "Cannot log in to the database server." They now redirect to the BetterMyAdmin page they
  name (or the home page).
- A page whose last path segment has a dot (a table named `logs.2024`) was also treated as a
  static file on a direct load; every page under `/s/` now goes through authentication.

### Features

- `SignonPage` modules get `returnTo`: the page the user asked for before being sent to the
  signon page (a path on this host, else `/`), so a signed-on user lands there instead of on the
  home page.

## 1.0.3 (2026-10-23)

### Fixes

- SQL editor in dark colour modes (every theme): keywords, strings and other tokens used the light
  palette (#708 on near-black), the caret was black and the selection light grey. The editor now
  colours tokens with the theme's SQL colours, as the highlighted query results already did, and
  draws the caret and the selection in the theme's colours; it follows a colour-mode change while open.

## 1.0.2 (2026-10-23)

### Fixes

- A user named by an email (`'name@company.com'@'%'`, as single sign-on creates) lost the
  Triggers and Events tabs and other privilege-dependent features: `CURRENT_USER()` was split at
  its first `@`. It is split at the last one now, as are the definers of routines, triggers and
  events, which were saved naming another account. Parity exception X55.
- Editing a routine, trigger or event whose definition has Windows line endings (`\r\n`) failed
  with "A fatal JavaScript error has occurred. Selection points outside of document" once the SQL
  editor had been opened earlier in the session.

## 1.0.1 (2026-10-23)

### Features

- `SignonPage` (server setting, BetterMyAdmin only): a signon server's login page can be a
  JavaScript module that BetterMyAdmin serves itself at `SignonURL`, on its own port, the way a
  phpMyAdmin signon page is a PHP file next to phpMyAdmin. The module gets the request and helpers
  to read and write the `SignonSession` cookie; `apps/server/examples/signon-page.mjs` is the
  example. Parity exception X54.

## 1.0.0 (2026-10-21)

The first release: a feature-for-feature TypeScript / React port of phpMyAdmin 6.0.0-dev
(reference commit in `docs/reference/reference-commit.txt`), served by one Node.js process.

### Features

- Every phpMyAdmin 6.0 feature area: server, database and table pages, browse grid with inline
  editing, sorting, foreign-key links and transformations, insert / edit, structure, indexes,
  partitions, relations, search / zoom / find-and-replace, query by example, designer, routines,
  events, triggers, tracking, central columns, normalization, charts, GIS, export and import in all
  phpMyAdmin formats, user accounts and privileges, status / monitor / advisor, replication, binary
  log, variables, settings and preferences, two-factor authentication, the setup script, the SQL
  editor and console.
- Parity is measured, not claimed: routes, template controls, config directives, messages and JS
  behaviours are all mapped (100%), the 707-item feature checklist is covered, and golden tests
  compare pages and outputs against a running phpMyAdmin on MySQL 8.0 / 8.4 and MariaDB 10.11 / 11.4.
  Intentional differences are listed in `docs/reference/parity-exceptions.md`.
- phpMyAdmin's four themes (pmahomme, original, metro, bootstrap), each with a dark variant, plus an
  optional `modern` theme in the style of shadcn/ui. pmahomme is the default.
- Docker image configured by the official phpMyAdmin image's variables (`PMA_HOST`, `PMA_ARBITRARY`,
  `PMA_USER`, …) and `BMA__<Directive>` overrides; `docker compose up` brings up a demo with MySQL.
- Upstream phpMyAdmin is tracked daily, with a recorded decision for every upstream commit.

### Fixes in the final pre-release pass

- Sidebar links: the Tables "New" item, a table's Columns "New" and Insert, and column entries
  opened the not-found page or an empty Change form.
- Layout: width utilities on `.input` controls were ignored; Radix's hidden checkbox inputs widened
  pages; the browse pager broke labels over lines; short grid values wrapped; the collapsed
  sidebar's button covered the breadcrumb; message cards had an empty strip; the partition editor's
  brackets sat above and below the expression input.
- SQL editor: an autocompletion list that arrived after the editor lost focus stayed open.
- Dark mode: SQL highlighting follows the app's colour mode.
- Accessibility: names for row checkboxes, function and value controls, query-by-example selects,
  GIS controls and other unnamed controls; pmahomme's card captions keep their legibility shadows.

### Known limitations

- Not yet independently security-audited. Do not expose the server publicly without a
  configuration file and TLS (see `docs/architecture/07-security.md`).
