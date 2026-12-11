# 21. Security review of the engine-neutral API and the PostgreSQL engine

An adversarial review of the engine-neutral server path (`/api/servers/:s/…`,
[18-multi-engine.md](18-multi-engine.md)) and of the PostgreSQL engine behind it, done against
PostgreSQL 19 and 15 in the development containers. The review changed no product code. Every
statement below is backed by a test that runs in the repository:

- an **invariant** is a passing test: the property holds, and the test fails if it stops holding;
- a **defect** is a test marked `it.fails` with a `DEFECT S-nn` comment: it asserts the behaviour
  that is wanted, so it turns red (as an unexpected pass) the day the defect is fixed, and the
  marker is then removed.

No finding of critical or high severity was made: no request without a login reached data, no
login reached what its database role could not, and no name, value or option was ever executed as
SQL. The seven medium findings are about what one authenticated login can make the server hold or
do (resource bounds), one write behind a GET, and one gate of the sign-on pipeline that admits more
than it reads as.

## Where the tests are

| File | Area | Invariants | Defects |
| --- | --- | --- | --- |
| `apps/server/test/pg/security-session.pg.test.ts` | logins, sessions, the token, identities, tabs, tickets | 22 | 2 |
| `apps/server/test/pg/security-injection.pg.test.ts` | hostile names, values, options; paging and splitting | 18 | 5 |
| `apps/server/test/pg/security-records.pg.test.ts` | keyless rows, concurrent change, policies, column grants, least privilege | 13 | 1 |
| `apps/server/test/pg/security-limits.pg.test.ts` | secrets, result and upload bounds, connections, imports | 17 | 6 |
| `apps/server/test/pg/security-fuzz.pg.test.ts` | seeded fuzzing of bodies, queries, paths, headers | 5 | 1 |
| `apps/server/test/unit/signon.security.test.ts` | gates, identity sources, sign-on page address | 9 | 2 |
| `apps/server/test/unit/transfer.security.test.ts` | file names, `Content-Disposition`, the upload reader | 5 | 0 |
| `packages/engine-postgresql/test/pg/hardening-tls.pgtest.ts` | what each `ssl_mode` sends, and to whom | 6 | 0 |
| | | **95** | **17** |

Run them with `BMA_PG_VERSION=19 pnpm exec vitest run --project pg apps/server/test/pg/security-`,
`pnpm exec vitest run --project unit apps/server/test/unit/signon.security.test.ts
apps/server/test/unit/transfer.security.test.ts` and, in `packages/engine-postgresql`,
`BMA_PG_PORT=5419 pnpm exec vitest run --config vitest.pg.config.ts test/pg/hardening-tls.pgtest.ts`.
`apps/server/test/pg/security-support.ts` holds the two helpers the suites share.

## Findings

Status: all seventeen findings, S-01 to S-17, are fixed and their tests are plain tests now.
What remains of S-06 and S-07 is said in the table of fixes below.

Severity is for an installation that follows the documentation: a login is a database role the
operator gave out, the application is reached over TLS, and several people share one server.

| Id | Severity | Where | How to reproduce | Expected | Proposed fix | Test |
| --- | --- | --- | --- | --- | --- | --- |
| S-01 | medium (**fixed**) | `apps/server/src/engines/console-sessions.ts:117` (`dropLogin`), `:95` (`close`) | Run `SELECT pg_sleep(600)` in a console tab, then `POST /api/auth/logout`. The request is answered, the socket is destroyed, and `pg_stat_activity` still shows the backend `active` until the statement ends by itself. | Logging out (and closing a tab) ends what the login was running. | Before `destroy()`, send the cancel request for every entry of `#running` that belongs to the login (what `execute/cancel` does), in `dropLogin`, `close` and the session-expiry path (`engines.dropSession`). | session: *cancels the statement of a tab that is still running* |
| S-02 | medium (**fixed**) | `packages/pg-dump/src/export-data.ts:65` (`COPY (<query>) TO STDOUT`), reached from `GET …/transfer/download/:id` (`apps/server/src/routes/engine-transfer.ts:244`) | `POST databases/:db/export` with `source.query.text = "DELETE FROM t RETURNING *"` (or `UPDATE … RETURNING`, or `WITH d AS (DELETE …) SELECT …`), then `GET` the ticket. The rows are deleted when the download starts. | An export reads. A GET changes nothing. | Run the export inside `BEGIN TRANSACTION READ ONLY`; refuse at ticket time a statement whose effect the query language classifies as anything but `read`. **Fixed: refused when the ticket is made (`routes/engine-transfer.ts`) and by the engine, which also runs the query in a read-only transaction.** | injection: *reads: a statement that writes is refused, and the GET of the file changes nothing*  |
| S-03 | medium (**fixed**) | `packages/engine-api/src/filter.ts:112` (no bound on `values`), compiled in `packages/engine-postgresql/src/server/data.ts` | `POST …/browse` with `filter: {field:['id'], op:'in', values:[70 000 values]}`. The driver writes the parameter count modulo 65536, the server answers a protocol violation (08P01), the API answers **502** `connection`. | 400 `VALIDATION` for a request that cannot be a statement; no protocol error on a pooled connection. | Bound `values` in `filterIssues` (10 000 a list is generous) and refuse, in the engine, any statement with more than 65 535 parameters before it is sent. **Fixed: `MAX_FILTER_VALUES` (10 000) in `filterIssues`, and `PgParams` refuses the 65 536th parameter.** | injection: *a list longer than a statement has parameters is refused as a request…*  |
| S-04 | medium (**fixed**) | `apps/server/src/engines/console-sessions.ts:62` | Send 14 `execute` requests at once, each with its own `tab` and a statement that sleeps. 14 backends are held; the cap of 8 tabs a login only evicts an *idle* tab, and a session is only counted after `await open()`. | At the cap with no idle tab, a new tab is refused with 409. | Reserve the slot before `open()` (count pending opens); when `mine.length >= perLogin` and no tab is idle, throw `ConsoleBusyError`. | limits: *console tabs are capped for a login when all of them are busy* |
| S-05 | medium (**fixed**) | `apps/server/src/routes/engine-transfer.ts:99` (`dedicated`) | Create 12 export tickets for `SELECT pg_sleep(60)` and `GET` them together (or start 12 imports). 12 connections of their own are opened; nothing counts them. Up to `ExecTimeLimit` (300 s) each. | A login holds a small, fixed number of transfer connections; more are refused (429 / 409). | A per-login semaphore for dedicated sessions in `ServerEngines` (2–4), and a bound for the process. | limits: *transfers are capped for a login…* |
| S-06 | medium (**fixed**) | `apps/server/src/engines/execute.ts:83` (`maxRows` bounds rows only), `packages/contracts/src/engine.ts` (`EngineExecuteRequest` has no `truncate`) | `POST …/execute` with `SELECT repeat('x', 20000000)`: a 20 MB JSON answer. With `repeat('x', 1e9)`, `lo_get` or a large `bytea` the server process holds the value several times over. | A console result is bounded in bytes as well as rows; a long cell is cut and marked, as in `browse`. | Give `execute` the `truncate` of `browse` with a configured default; stop reading a result whose encoded size passes a configured bound and report `hasMore`. | limits: *the console does not answer with a cell of tens of megabytes in full* |
| S-16 | medium (**fixed**) | `apps/server/src/auth/gates.ts:33`, `:42`, `:59`; `apps/server/src/auth/identity/oidc.ts:227` | `gate: allowGroups(['dba'])` with an OIDC source that accepts bearer tokens. A bearer token without an `email` claim is classified `service`; `allowGroups` and `allowEmailDomains` answer *allow* for every identity that is not a person (and `allowClients` for every person). A person outside the group signs on with their own access token. | A list gate admits its members only; the recorded decision for sign-on was that the gate fails closed. | A list gate refuses identities of the other kind unless told otherwise (`{ services: 'allow' }`); `anyOf` stays the way to say "these groups or these clients". Classify a bearer token as a service only on the provider's client-credentials marker (`azp`/`client_id` equal to `sub`, or a configured claim). **Fixed: a list refuses the other kind of identity unless told otherwise (`services`, `people`), `sources` limits a list to identity sources, and a bearer token is a service only on a client-credentials mark (`bearer.service`).** | unit signon: *a gate that lists groups or domains does not admit an identity that is no person*  |
| S-07 | low (**fixed**) | `apps/server/src/routes/engine-transfer.ts:99` is the only user of `ExecTimeLimit`; `apps/server/src/engines/execute.ts` | With `ExecTimeLimit = 2`, `POST …/execute` of `SELECT pg_sleep(7)` runs 7 s. Browse with a raw filter, `EXPLAIN ANALYZE` and maintenance are unbounded too. | The limit of the configuration bounds every statement the application runs for a request, or the documentation says it does not. | Apply the limit as the abort signal of execute / browse / explain / maintenance, or set `statement_timeout` on the session when the limit is positive. | limits: *a console statement is ended by ExecTimeLimit…* |
| S-08 | low (**fixed**) | `packages/pg-dump/src/load.ts:80` (`new TextDecoder('utf-8')`) | Import a script with a byte that is not UTF-8 (`INSERT … 'caf\xE9'`). It is stored as U+FFFD and the import reports success. A LATIN1 dump is loaded with every non-ASCII character replaced. | An issue with the line, or the bytes sent as the file's `client_encoding` says. | Decode with `fatal: true` and report the line; or honour `SET client_encoding` of the file. **Fixed: the import decodes strictly and reports an issue with the line; nothing after the bytes is run.** | limits: *bytes that are not UTF-8 are reported, not stored as U+FFFD*  |
| S-09 | low (**fixed**) | `packages/engine-postgresql/src/server/connector.ts:318` (`quoteIdentAlways(schema)`), `apps/server/src/engines/http.ts:212` | `GET …/schemas/%00/tables/%00`: `RangeError` from pg-sql, **500** `INTERNAL`, stack trace in the server's error output. | 400. | Refuse U+0000 in a name of the path in `namespaceOf` / `containerOf`; have the connector turn quoting errors into an `invalid-value` engine error. **Fixed: `http/path-hygiene.ts` refuses a NUL in the path with 400. The connector still does not translate quoting errors (it belongs to another change).** | fuzz: *a NUL in the schema of the path is a refusal…*  |
| S-12 | low (**fixed**) | `apps/server/src/engines/http.ts:212` | `GET /api/servers/1/databases/x%00/completion`: the NUL reaches the startup packet, the server answers 08P01, the API answers **502**. One failed connection attempt on the server for each request. | 400, no connection attempt. | As S-09. **Fixed as S-09.** | injection: *a database name with a NUL is refused as a request*  |
| S-10 | low (**fixed**) | `apps/server/src/routes/server.ts:55` (`Number(c.req.param('s'))`) | `/api/servers/1e0/tree`, `/01/`, `/0x1/`, `/+1/`, `/%201/` all answer as server 1. | One spelling of a server index; 404 for the others. Path rules of a proxy or a WAF in front otherwise see addresses the application reads differently. | Accept `/^[1-9][0-9]*$/` only. **Fixed: `/^[1-9][0-9]{0,8}$/` only.** | session: *the server index of the path has one spelling*  |
| S-11 | low (**fixed**) | routing of `apps/server/src/routes/engine.ts` (path parameters) | A schema or table named `..` or `.`: `GET …/schemas/%2E%2E/tables/%2E%2E/definition` is resolved as a dot segment and answered as `…/databases/:db/definition`, another resource than the one named. Nothing is reached that the login could not ask for directly. | Such names are addressable, and a path means what it says. | Refuse a raw path with an encoded dot segment (400); address such names with the reference form (`GET /definition?ref=`), which works today. **Fixed as proposed: a request line with a percent-encoded dot segment is refused with 400 (`http/path-hygiene.ts`, where the runtime keeps the request line); such names are addressed with `?ref=`.** | injection: *a schema and a table named ".." are described under their own address*  |
| S-13 | low (**fixed**) | filter compilation in `packages/engine-postgresql/src/server/data.ts` | `browse` with `LIKE` on a `numeric` column, `contains` on an `integer`, `gt` on `jsonb`: accepted, although `types/describe` does not declare these operators for these types and `packages/engine-api/src/filter.ts` says an operator is one the type declares. Values stay parameters: not an injection. | 400 for an operator the type does not declare. | Compile only operators of the field's `TypeInfo.operators`. **Fixed: a column carries the operators its type declares and only those are compiled; `jsonContains` and `hasKey` are now declared for jsonb.** | injection: *an operator the type of the field does not declare is refused*  |
| S-14 | low (**fixed**) | `packages/engine-postgresql/src/server/data.ts:407` (`RETURNING` of every column) | A role with `UPDATE (shown)` and `SELECT (id, shown)` on a table edits `shown` with `returning: true` (what the grid sends): refused with 42501. Without `returning` the edit is applied. Nothing leaks. | The edit is applied and returns the columns the role may read. | Return the columns the role may `SELECT` (`has_column_privilege`, already known to the description). | records: *an edit that asks for the row back returns the columns the role may read* |
| S-15 | low (**fixed**) | `apps/server/src/engines/http.ts:105` (`statementLog`), `apps/server/src/http/sql-log.ts` | With `DBG.sql` and `DBG.sqllog`, type `CREATE ROLE r PASSWORD '…'` (or `CREATE USER MAPPING … OPTIONS (password '…')`) in the console. The line in the server's error output has the password; statements the application builds itself are logged with `'********'`. | The same redaction for statements of the console. | Pass console statements through the redaction of `role-sql.ts` before they are recorded: the literal after `PASSWORD`, the values of `password` / `passfile` / `sslpassword` options. | limits: *a password typed in the console is not written to the statement log* |
| S-17 | low (**fixed**) | `apps/server/src/auth/identity/trusted-proxy.ts:16` (`ctx.peerIp ?? ctx.clientIp`) | Call a trusted-header source with a context that has no `peerIp`: the address `TrustedProxies` / `X-Forwarded-For` names decides whether the peer is a trusted proxy. The server's own entry point always passes `peerIp` (`''` when unknown, which is refused); only a sign-on script that builds the context itself is exposed. | An unknown peer is not a trusted proxy. | Drop the fallback. **Fixed: no fallback; an unknown peer is not a trusted proxy.** | unit signon: *is not believed when the address of the connection is unknown*  |

### Observations without a failing test

These are recorded so that they are decided, not because a test shows a defect.

- **Record identities do not expire by time.** A token is `HMAC(session secret + installation secret, user, server, container, identity)` (`apps/server/src/engines/http.ts`, `signature`). It is worthless in another session, for another role, on another server and for another table, and it dies with the logout (all tested). Within a session it is valid for as long as the row is: a keyless row's identity is spent by the first change of the row, a keyed row's identity names the key. That is the design of `identity.ts` and is sound; "expiry" is the session's.
- **An edit of a keyed row is last-writer-wins per column.** Only the columns of the change are written, so another writer's change to other columns is kept (tested), but two writers of the same column are not told of each other. phpMyAdmin behaves the same. If optimistic concurrency is wanted, the row digest that keyless identities carry can be offered for keyed rows as an option of the change set.
- **Capabilities are computed once per login and database** (`engines/http.ts`, `capabilities`). A privilege revoked during the session leaves the route open, and the server then refuses the statement (tested: 4xx, nothing changed). The page shows controls it should not until the next login; nothing is bypassed.
- **Export tickets**: bound to the session and the server, single use, ten minutes, refused after logout (all tested). The store (`engine-transfer.ts:62`) is pruned only when a ticket is created and has no bound per session: a login can park tickets of a few hundred bytes each for ten minutes. Bounding tickets per session comes for free with the fix of S-05.
- **`X-Forwarded-Proto` is believed from any peer** (`apps/server/src/app.ts:211`). With `ForceSSL`, a client that sends the header over plain HTTP is served and gets `Secure` cookies. A browser never sends this header by itself, so the exposure is a client that opts out of the redirect; it should still be read only from `TrustedProxies`.
- **Cloudflare Access without `teamDomain` and `audience`** reads the assertion unverified, including its expiry, from any peer: the mode that was asked for ("allow unverified"), marked `verified: false`. It is only as strong as the network path; pairing it with a list of proxy addresses, as the trusted-header source requires, would make the unverified mode safe to recommend.
- **Passwords of user mappings and subscriptions** appear in no list, property, tree, search, status or replication answer (tested). They are in the script of the database (`…/definition`, the dump), which is what `pg_dump` shows a superuser; a role that cannot read `pg_user_mapping` options does not get them.
- **`ssl_mode` in a hand-built `ServerConfig`** that is none of the six values is read as `prefer` by the engine (`connector.ts:68`). The configuration schema only admits the six values and the server derives the mode from `ssl` / `ssl_verify` (`engines/registry.ts:41`), so this is reachable from a sign-on script only; refusing an unknown mode there would fail closed.
- **A NUL-free but non-canonical path** (`…/tables/fz/`, doubled slashes) is answered 404, never matched to another route (tested).

### Fixed since the review

| ID | What changed |
|---|---|
| S-01 | The end of a login (`ConsoleSessions.dropLogin`) and `execute/close` send the cancel request for what the login's tabs and named runs are executing before the connections are ended. |
| S-04 | A session being opened counts against the login's eight; at the limit with no idle tab a new tab is `409 CONFLICT`. A tab without a transaction makes room before one with. |
| S-05 | `TransferSlots` (`engines/transfer-slots.ts`): four downloads and imports at once for a login, 32 for the process; one more is `409 CONFLICT`. |
| S-06 | `execute` takes `truncate` (default 1 MiB a cell, at most 16 MiB): a longer cell is cut and named in `truncated`; a result ends (`hasMore`) where its cells pass 32 MiB together. The value still crosses from the database server to the application once. |
| S-07 | `ExecTimeLimit` ends a console statement (the statement is cancelled; its error is `57014`). Browse, explain and maintenance are still bounded only by the server's `statement_timeout`. |
| S-14 | `RETURNING` names the columns the role may read; another column is `NULL` in the returned record. |
| S-15 | Console statements are logged through `redactSecrets` (`packages/pg-sql`): the literal after `PASSWORD`, the values of `password`, `passfile`, `sslpassword`, `sslkey` options, and the same inside a connection string. |

## Reviewed and found sound

Each line names the test that keeps it true.

**Authentication and authorisation**

- Every reading and every writing route answers 401 without a login, also with the valid token of an anonymous session; a made-up session cookie is neither a login nor adopted as the session id (*a request without a login*).
- A login on server 1 is no login on server 2 on any route; a record identity and an export ticket of one server are refused on the other (*another server of the configuration*).
- The session id changes at login; the id from before the login and the id from before the logout are worth nothing afterwards. Cookies are `HttpOnly` (except the double-submit token), `SameSite=Strict`, and `Secure` under TLS; the password is in no cookie (*the session cookie*, *the login password is in no cookie…*).
- Console tabs, runs (`execute/cancel`) and export tickets belong to the session that made them: the same tab name in another session of the same role is another connection, a foreign `runId` cancels nothing, a ticket is refused to another login of the same browser (*what one session holds is worth nothing in another*).
- Logout ends pooled connections and console tabs, open transactions included (*the logout*; a statement still running is cancelled, S-01).
- A capability the role lacks closes the route and its siblings alike (preview, apply, the namespaced spelling); backend ids are numbers, never SQL (*a capability the role does not have*).
- `AllowRoot`, `AllowNoPassword`, the allow/deny rules and the other auth types were already covered by `auth.pg.test.ts` and were re-read, not re-tested.

**The token of state-changing requests**

- Every writing route of the neutral API (31 of them) refuses a missing, a wrong and another session's `X-BMA-Token` with 403 `CSRF` and changes nothing; the check is one middleware in front of all routes (`app.ts:163`), so a new route cannot forget it. Writing routes do not answer to GET, PUT, DELETE or PATCH. The reading routes move no sequence, reset no statistics and leave no transaction open (*the token of state-changing requests*).
- The sign-on password form has its own sealed, `SameSite=Strict` form token compared in constant time, plus an `Origin` check (`signon-provisioning.ts:660–705`, read).

**Injection**

- 70 hostile names (about forty chosen by hand, the rest from a seeded generator: quotes, backslashes, dollar quotes, comment markers, line breaks, reserved words, confusables, bidi and zero-width characters, emoji, 63-byte names, format and placeholder syntax) as schema, table and column names go through the tree, search, describe, browse with filter / sort / projection, count, insert form, insert, update and delete by identity, definition (which is then executed and recreates the table), the object routes, maintenance, privileges, CSV export, dump and CSV import. Every hostile name carries a payload that would create a marked table and role if it were ever read as SQL; each suite ends by proving none exists and the canary row is alive (*hostile names of schemas, tables and columns*).
- The same names as role names: create, read, grants, grant, stored settings (*hostile names of roles*).
- Filter values are values under every operator and type; fields, operators, directions and projections that are not names are refused; the function of a change is one of the list; a raw filter is one predicate and cannot end the statement; type names, references, search text and a database name that looks like a connection string are data; options of maintenance, explain, export and import are values of their lists; `EXPLAIN` takes one statement and `EXPLAIN ANALYZE` of a write leaves the data as it was (*values and request members that are SQL to a careless builder*).
- Filter depth (32), node count (1000), sort (64), projection (2000) and page limits are enforced before compilation.
- An `orderBy` column of the console is a quoted name of the result; paging rewrites what was written whatever follows it (comments, nested comments, dollar quotes, CTEs, set operations, existing `LIMIT` / `OFFSET` / `FETCH`, `FOR UPDATE`, `TABLE`, `VALUES`); a writing CTE runs once; the script splitter is not fooled by strings, dollar quotes, comments, `E''` and `U&''` (*the paging of a console statement*).
- File names and `Content-Disposition`: no path, control character or quote survives, values are not expanded twice, the header is one value with exactly its two parameters (*the name of a file to download*).

**Record identities and change sets**

- Tampered, truncated, re-cased, padded and oversized tokens are refused; a signature of one row does not carry the identity of another (*a record identity is bound to the session, the login, the table and the row*).
- Keyless rows: three identical rows have three identities and an edit of one touches one; an identity is spent by its first use; a row changed by someone else is not edited; the place of a deleted row reused after `VACUUM` is not edited by the old identity; a change set with one change that matches nothing changes nothing (*rows without a key*).
- Keyed rows: an identity never matches a second row, key collisions roll the whole set back, generated and identity columns cannot be written (*rows with a key*).
- Row-level security: a role sees, counts, edits and deletes its own rows only; `WITH CHECK` violations and key collisions with hidden rows are refusals that show nothing of the hidden row; an identity taken from a superuser's page is worth nothing to the role (*rows behind a policy*).

**Secrets**

- A role password (created, altered, own, with a quote in it) is in no answer, header, error envelope, `pg_stat_activity` text or statement-log line: the statement sent carries a SCRAM verifier and is logged with `'********'`; an account change that fails reports the error without the statement (*a password of a role is in no answer…*).
- The login password is in no cookie or session answer; a wrong one is not echoed.
- TLS: `require`, `verify-ca` and `verify-full` send nothing in clear to a peer that answers "no TLS" (a stripping attacker); `verify-ca` and `verify-full` refuse an unknown certificate before sending anything; `verify-full` refuses a certificate for another name even when its authority is trusted, `verify-ca` accepts it; no mode ever sends the password itself; a choice made for one mode is not remembered for another (`hardening-tls.pgtest.ts`).

**Resource limits**

- Results of tens of millions of rows are read a page at a time, also for statements that cannot be rewritten; `browse` cuts long values; values nested thousands of levels deep are data.
- Statements without a tab share a pool of four connections a login; idle tabs are capped at eight; a busy tab takes no second statement; a request that is closed ends its statement.
- A download that is given up frees its backend; a download that is not read does not run ahead of its reader (back-pressure reaches the server's `COPY`).
- Imports: a gzip bomb stops at the decompressed limit without being unpacked; `MaxUploadSize` holds whatever `Content-Length` says; 200 000 statements, 5 000 failing statements (1 000 reported) and a statement that never ends are bounded by `ExecTimeLimit`; a `COPY` block without an end, NUL bytes, open quotes and comments, and psql commands end with a report and read no file of the server; every connection is given back.

**Error handling**

- 2 100 seeded requests (bodies of every JSON type, mutated valid bodies, prototype-pollution keys, query strings, malformed percent-encoding), 1 368 non-JSON or non-object bodies, odd paths and lying headers: no 5xx, no stack trace, no file path, and every refusal is a JSON envelope (S-09 and S-12 are the two exceptions, both NUL).
- Notices and errors with control characters and markup come back as JSON strings with `nosniff`. `apps/web/src/features/engine/**` has no `dangerouslySetInnerHTML`, `innerHTML`, `insertAdjacentHTML`, `srcDoc` or script URL (searched); React escapes what the engine pages render.

**Sign-on pipeline**

- OIDC (`identity/oidc.ts`, read): state, nonce and a PKCE S256 verifier per flow in a sealed, `HttpOnly`, ten-minute cookie; state compared in constant time; issuer, audience, `azp`, expiry and not-before checked; `email_verified: false` refused; UserInfo bound to the token's subject. `signon-oidc.test.ts` already tests these.
- Return addresses are paths of this origin (`safeReturn`, `signonPagePath`: no scheme, no `//`, no backslash) (*the address of a sign-on page*).
- A trusted-header identity is believed from a listed proxy only, by the address of the connection, not the forwarded one; a source without a proxy list cannot be constructed (*an identity read from a header*).
- Cloudflare Access with a team and an audience refuses `alg: none`, HS256, an unknown key and a forged signature.
- The HTTP gate fails closed on anything but `"allow": true`: wrong types, non-200, non-JSON, a timeout, a past or unreadable `until`; it sends the listed identity fields and nothing else. The decision cache is keyed by server, source, kind and subject, bounded in size, and never outlives `until` (read).

**Least privilege**

- A role with `CONNECT` and nothing else, and a role with privileges on some columns of one table, walk every page-backing route: no 5xx, every refusal an envelope, no row or column they may not read in any answer; a column they may not read cannot be reached through projection, filter or sort (*a role that may do little*).

## What could not be tested here

- **TLS against a real server.** The development containers run without TLS. The modes were tested against a listener that speaks the first step of the protocol; `tls.pgtest.ts` covers a real TLS server when `BMA_PG_TLS_PORT` is given.
- **A 1 GB cell and true memory exhaustion.** The machine is shared; S-06 is shown with 20 MB, and the back-pressure test bounds resident memory over 2.5 seconds, not until exhaustion.
- **Pool exhaustion to `max_connections`.** S-04 and S-05 are shown with 12–14 connections, not by filling the server other suites were using.
- **Zip uploads and zip bombs.** The upload reader unpacks gzip only; zip is an export format. Nothing to attack.
- **Process arguments.** `pg_dump`-compatible output is produced in process (`packages/pg-dump`); no child process receives a password. Confirmed by reading, not by a test.
- **A browser.** Cookie flags, the token and the absence of unsafe HTML sinks were checked at the HTTP and source level; no browser-driven XSS or CSRF test was run.
- **The MySQL path, the agent API and the metadata store** are outside this review.
- **OIDC against a live provider, NetBird and Cloudflare end to end.** The sources were read and unit-tested with made tokens.
- **PostgreSQL 16–18.** The suites ran on 19 and 15; one difference showed (15 accepts a line break in a role name, 19 refuses it) and the test accepts both.
