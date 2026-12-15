# 16 — Agent API and MCP (BetterMyAdmin only, X60)

phpMyAdmin has no API for programs. BetterMyAdmin adds a small JSON API and an MCP endpoint for AI
agents and scripts, off unless `AgentApi` (user docs: `docs-site/agents.rst`).

It serves every engine. One question decides which of two services answers
(`ServerEngines.mysqlPages(i)`, asked once, in `agent/auth.ts`): a MySQL or MariaDB server keeps
the service built on phpMyAdmin's page services, with its answers, tools and behaviour unchanged;
every other engine (PostgreSQL, SQL Server, SQLite) is served by one service written against the
engine interface (`docs/architecture/18-multi-engine.md`). Both implement `AgentOps`
(`agent/ops.ts`), and the routes and the MCP endpoint know only that.

| Concern | Where |
|---|---|
| Routes, mounted at `/api/agent` before the session and CSRF middlewares | `apps/server/src/agent/routes.ts`, `apps/server/src/app.ts` |
| Authentication per request, and the choice of service | `apps/server/src/agent/auth.ts` |
| The operations every service has, and a server's profile | `apps/server/src/agent/ops.ts` |
| Operations on MySQL and MariaDB | `apps/server/src/agent/service.ts` |
| Operations on the engine interface | `apps/server/src/agent/neutral.ts` |
| Objects, definitions, relations and triggers through the engine interface, for both services | `apps/server/src/agent/objects.ts` |
| MCP (JSON-RPC over POST, protocol 2025-06-18 / 2025-03-26 / 2024-11-05) | `apps/server/src/agent/mcp.ts` |
| Tests | MySQL: `apps/server/test/int/agent-api.test.ts`. PostgreSQL: `apps/server/test/pg/agent-api.pg.test.ts`. SQL Server: `apps/server/test/mssql/agent-api.mssql.test.ts`. SQLite: `apps/server/test/unit/agent-sqlite.test.ts`. Tools from a profile, idle pools: `apps/server/test/unit/agent-mcp.test.ts`. The shared client and MCP conversation: `apps/server/test/support/agent.ts` |

- **Credentials** by `auth_type`: `config` the configured user; `cookie` / `http` HTTP Basic;
  `signon` the SignonPage module's optional `agentCredentials(request, {server, clientIp})` export.
  Then `checkRules` (AllowDeny, AllowRoot, AllowNoPassword) and the login limiter (`LoginRateLimit`,
  per IP and user), as a login. A refused login (MySQL 1044/1045/1698; an engine error of kind
  `auth`) is a 401 and counts as a failure. On an engine of the interface `AllowRoot = false` also
  asks the session whether the account is an administrator (`Session.account().privileged`), as
  the login form does: a PostgreSQL superuser is refused whatever its name.
- **No shared account.** Every connection is opened with the request's own credentials; there is
  no service account, and nothing runs as anyone else.
- **An engine without accounts** (SQLite, `authentication: 'none'`): the person is who the request
  is. With HTTP Basic the name and password are checked by the server's `login_server`
  (`accountlessLogin`, as the login form; the answer is remembered for a minute per credential set
  and address), with `signon` the hook returns `person: {email, groups}`, which goes into the
  `OpenRequest` and the pool key. The engine applies its access rules to that person.
- **Connections**: a pool per credential set (`agent:<sha256(server, user, password, person)>`),
  outside the session sweep. MySQL's close when idle (`ConnectionPool.idleTimeout`); an engine's
  are dropped after ten minutes without a request (`ServerEngines.agentInUse`, `dropIdleAgents`).
  A login that fails drops its pool at once.
- **Cross-site**: an `Origin` of another host is refused; a POST must be `application/json`.
- **The profile** (`AgentProfile`) is what a server has, read from the engine's descriptor and the
  capabilities of the login's connection: `schemas` (a namespace level below the database),
  `querySchema` (capability `query.defaultSchema`), `readOnly` (capability `query.readOnly`),
  `explain` / `analyze` (the `explain` port, `query.explain` and `query.explain.analyze`),
  `objectKinds` (the descriptor's `searchKinds` this connection has, `searchKindsOf`) and
  `definitions` (the `definitions` port and `structure.definitions`). The MCP tool list and each tool's arguments are made from it (`neutralTools`),
  and so is the refusal of what is missing: a request body is a strict schema, a tool call with an
  argument the tool does not list, or a value outside an argument's `enum`, is `-32602`, and an option the server lacks is `UNSUPPORTED`.
  Nothing asked for is dropped silently. No code outside the engines asks which engine it is.
- **Query on MySQL**: `splitSql` like the SQL box, `USE db`, the SQL box's LIMIT rule
  (`isAppendLimitClause`, one row more to report `truncated`), `AllowUserDropDatabase`, stop at the
  first error. Values as the server's text, binary (`charsetnr` 63 on string types) as base64.
- **Query on the engine interface**: split by the engine's `queryLanguage` port, a session in the
  scope the request names (database, schema), each pageable statement rewritten by the port to
  fetch `maxRows + 1` rows (run as written when the rewrite is a syntax error), stop at the first
  error item. Cells as the engine's text, binary as base64. The request's signal and
  `ExecTimeLimit` end a statement.
- **Read-only** is `ExecuteOptions.readOnly` (interface revision 5), passed per statement. The
  application never classifies SQL. PostgreSQL runs the statement in a read-only transaction,
  SQLite under `query_only`; MySQL and SQL Server do not have the capability, and the option is
  refused there.
- **Describe on the engine interface**: `catalog.describe`, plus the `definitions` port for the
  statement that creates the table. Without a schema the table is looked for in every schema of
  the database; two matches are a validation error that lists them.
- **Objects and definitions** (`list_objects`, `get_definition`; `agent/objects.ts`) are the same
  code for both services: `catalog.children` by kind for the list, `catalog.exists` and the
  `definitions` port for a definition. The MySQL service opens a `MysqlSession` on its own
  connection for them, and for the foreign keys, checks and triggers of `describe_table`
  (`catalog.describe`), so nothing about them is written twice. A routine an engine lists with
  its arguments (`name(arguments)`, PostgreSQL) is also found by its name alone when only one
  routine has it. Both tools only read; there is no write or administration tool.
- **A schema for a statement** (`schema` on `query` and `explain`) is the scope of the session, and
  it is taken only with `query.defaultSchema`: PostgreSQL puts the schema first in `search_path`.
  SQL Server (the default schema is the database user's) and SQLite (`temp`, then `main`) cannot
  be told, and refuse it.
- **Explain** is the `explain` port. `analyze` needs `query.explain.analyze` (PostgreSQL,
  SQL Server), and is refused without it rather than answered with the plan alone. SQLite's port
  (`packages/engine-sqlite/src/server/explain.ts`) runs `EXPLAIN QUERY PLAN` for one reading or
  changing statement; the tree has SQLite's own lines and no numbers.
- **Why MySQL and SQL Server still have no read-only queries**: the promise must be the server's.
  On MySQL 8.4, inside `START TRANSACTION READ ONLY`, a `CALL` of a procedure that does
  `COMMIT; INSERT` leaves the row in the table, and a `CREATE TABLE` runs; the session and global
  read-only settings can be changed back by the statement or the user. SQL Server has no
  read-only transaction. Until a server has a mode a statement cannot leave, the option stays
  refused there.
- **Not applied on the engine interface**: `only_db`, `hide_db` and `AllowUserDropDatabase`, which
  are settings of the MySQL page services. The neutral pages do not read them either.
- **Not recorded** in the SQL history or the console: there is no session to show it in.
