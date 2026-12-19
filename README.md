<div align="center">

# BetterMyAdmin

**phpMyAdmin, rebuilt for today.** Every feature you know, in a fast TypeScript and React app.<br>
No PHP, no Apache: one Node.js process or one Docker image. Ready for AI agents, with a built-in MCP server.

[![Release](https://img.shields.io/github/v/release/cB-Sigma/better-myadmin?style=flat-square)](https://github.com/cB-Sigma/better-myadmin/releases)
[![Docker image](https://img.shields.io/badge/docker-ghcr.io%2Fcb--sigma%2Fbetter--myadmin-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/cB-Sigma/better-myadmin/pkgs/container/better-myadmin)
[![Docs](https://img.shields.io/badge/docs-cb--sigma.github.io-0F766E?style=flat-square)](https://cb-sigma.github.io/better-myadmin/)
[![License: GPL-2.0-only](https://img.shields.io/badge/license-GPL--2.0--only-blue?style=flat-square)](LICENSE)

[**Documentation**](https://cb-sigma.github.io/better-myadmin/) ·
[Install](https://cb-sigma.github.io/better-myadmin/setup.html) ·
[Configuration](https://cb-sigma.github.io/better-myadmin/config.html) ·
[Changelog](CHANGELOG.md)

<img src="docs/screenshots/hero.jpg" alt="Browsing a table in BetterMyAdmin's modern dark theme" width="100%">

</div>

## Supported databases

| Database | Versions | Status | What works |
|----------|----------|--------|------------|
| **MySQL** | 8.0, 8.4 | ✅ Stable | Everything phpMyAdmin does, [measured](docs/parity.md) against 707 checklist items |
| **MariaDB** | 10.11, 11.4 | ✅ Stable | Everything phpMyAdmin does |
| **PostgreSQL** | 15 – 19 | ✅ Stable | phpMyAdmin's pages for PostgreSQL: browse and edit with foreign-key links, SQL with transactions and query plans, forms to create and alter objects, roles and privileges, export and import (SQL, CSV and the other formats), status, monitor and advisor, activity, configuration, maintenance, extensions, bookmarks, tracking, ER diagram, Compare, replication, PostGIS, pg_cron jobs ([docs](https://cb-sigma.github.io/better-myadmin/postgresql.html)) |
| **SQL Server** | 2017 – 2025 (2012+ expected) | ✅ Stable | phpMyAdmin's pages for SQL Server: browse and edit with foreign-key links, T-SQL with `GO` batches and query plans, forms to create and alter objects, the Designer, logins, users, roles and GRANT/DENY, export and import (T-SQL, CSV), status, monitor and advisor, activity, configuration, maintenance, SQL Server Agent jobs ([docs](https://cb-sigma.github.io/better-myadmin/sqlserver.html)) |
| **SQLite** | files on the server (Node 22.20+) | ✅ Stable | Configured files and folders with per-person access rules, browse and edit with foreign-key links, SQL, forms to create and alter tables (with SQLite's table rebuild), the Designer, export and import (SQL dump, CSV, the database file), maintenance and PRAGMA settings ([docs](https://cb-sigma.github.io/better-myadmin/sqlite.html)) |

PostgreSQL is stable since 1.4.0, SQL Server and SQLite since 1.5.0; what each does not have is
listed in its docs. All engines share the same shell, grid, foreign-key links, bookmarks and agent
API, and can share one installation, each server set with its `engine`.

## Quick start

```bash
docker run -d -p 8080:80 -e BMA_HOST=mysql.example.org ghcr.io/cb-sigma/better-myadmin:latest
```

Open http://localhost:8080 and log in with your MySQL or MariaDB account. Already running the
`phpmyadmin` image? Swap the image name and keep your `PMA_*` variables, because both naming
schemes work ([variables](https://cb-sigma.github.io/better-myadmin/setup.html#docker-vars)).

For PostgreSQL or SQL Server, set `BMA_ENGINE` (or `BMA_ENGINES`, one per host); for SQLite, mount
a folder and set `BMA_SQLITE_DIRECTORY` and `BMA_SQLITE_AUTH`. The pages linked in the table above
have the details.

Or try it in your browser with a demo database, with nothing to install:

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/cB-Sigma/better-myadmin?quickstart=1)

## Why BetterMyAdmin

|     |     |
|-----|-----|
| ⚡ **Fast** | A single-page app with a virtualized grid and pooled connections. Pages switch instantly and large tables scroll smoothly. |
| 🧩 **Complete** | Browse, search, insert and edit, structure, SQL editor and console, import and export, the designer, privileges, replication, status, routines, events and triggers. It covers all of phpMyAdmin, [measured](docs/parity.md) against 707 checklist items. |
| 🔁 **Drop-in** | phpMyAdmin's pages, settings, configuration storage and Docker variables. Converting an existing `config.inc.php` takes one command. |
| 📱 **Works on phones** | Every page fits a phone: a slide-in navigation drawer, tables that scroll in place, full-screen dialogs and 40px touch targets. The desktop layout is unchanged. |
| 🎨 **Good-looking** | phpMyAdmin's themes plus Modern, Classic and Native, each with light and dark modes. |
| ✨ **Beyond phpMyAdmin** | [Query tabs, a command palette, an ER diagram, knowledge graph export, a live dashboard and slow query analysis](#beyond-phpmyadmin), added on top of everything phpMyAdmin does. |
| 🤖 **Agent-ready** | A built-in [MCP server](#ai-agents-and-mcp) and JSON API let Claude Code and other agents explore schemas and run SQL on MySQL, MariaDB, PostgreSQL, SQL Server and SQLite, as a database user with that user's privileges. |
| 🔒 **Safer defaults** | Session-id-only cookies, login rate limiting, and no PHP to patch. |
| 📦 **Simple to run** | One process and one port, with sessions in SQLite or Redis. Runs on Node 22.5+ (22.20+ for SQLite servers), or from the Docker image. |

<table>
<tr>
<td width="50%"><img src="docs/screenshots/sql.jpg" alt="SQL editor with results"><br><sub><b>SQL editor:</b> highlighting, autocomplete, inline-editable results</sub></td>
<td width="50%"><img src="docs/screenshots/designer.jpg" alt="Designer with relations"><br><sub><b>Designer:</b> tables, foreign keys and the visual query builder</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/structure.jpg" alt="Database structure in the native dark theme"><br><sub><b>Structure:</b> every table at a glance, with bulk actions</sub></td>
<td width="50%"><img src="docs/screenshots/themes.jpg" alt="pmahomme, Modern, Classic and Native themes"><br><sub><b>Themes:</b> pmahomme (default), Modern, Classic, Native, light and dark</sub></td>
</tr>
</table>

## Beyond phpMyAdmin

Everything phpMyAdmin does is here, and BetterMyAdmin adds the tools people usually reach for a
second app to get:

<table>
<tr>
<td width="50%"><img src="docs/screenshots/tabs.jpg" alt="SQL page with three query tabs"><br><sub><b>Query tabs:</b> several queries side by side, each with its own results, kept across reloads</sub></td>
<td width="50%"><img src="docs/screenshots/palette.jpg" alt="Command palette in the modern dark theme"><br><sub><b>Command palette:</b> <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> to jump to any table, page or action</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/diagram.jpg" alt="Automatic ER diagram of a database"><br><sub><b>ER diagram:</b> every table and foreign key, laid out automatically; export to SVG or PNG</sub></td>
<td width="50%"><img src="docs/screenshots/dashboard.jpg" alt="Live server dashboard"><br><sub><b>Live dashboard:</b> queries per second, connections, buffer pool, traffic and replication lag</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/slow-queries.jpg" alt="Slow queries with a statement's EXPLAIN"><br><sub><b>Slow queries:</b> the costliest statements by shape, with the full query and a one-click EXPLAIN</sub></td>
<td width="50%"><img src="docs/screenshots/knowledge-graph.jpg" alt="Knowledge graph export with a Turtle preview"><br><sub><b>Knowledge graph:</b> a database as an ontology, a graph or a semantic model: OWL, RDFS, SHACL, R2RML, Cypher, GraphML, GEXF, CSV, JSON, Apache Ossie (OSI); relations without a foreign key are suggested from recorded joins, names and values</sub></td>
</tr>
</table>

- **AI agents:** a built-in MCP server and JSON API, [below](#ai-agents-and-mcp).

### On your phone

The same app, laid out for a phone screen: navigation in a drawer, the browse grid scrolling in
place, and the live dashboard in one column. Desktop pages are pixel-for-pixel what they were.

<img src="docs/screenshots/mobile.jpg" alt="BetterMyAdmin on three phones: navigation drawer, browsing a table, live dashboard in the modern dark theme" width="100%">

Writing SQL on a phone: autocomplete as you type, **Go** always at the bottom of the screen, the
query options folded under **Options**, and the results with the grid scrolling in place.

<img src="docs/screenshots/mobile-sql.jpg" alt="The SQL page on three phones: typing a query with autocomplete, the query options opened, the results" width="100%">

## AI agents and MCP

Agents don't need the web interface. Set `AgentApi: true` (or `BMA__AgentApi=true`), and
BetterMyAdmin serves an MCP server and a small JSON API next to the UI:

| Tool | What it does |
|---|---|
| `list_databases` | The databases this user can see |
| `list_schemas` | The schemas of a database (PostgreSQL, SQL Server, SQLite) |
| `list_tables` | Tables and views, with row estimate and comment |
| `describe_table` | Columns, keys, indexes, foreign keys, checks, triggers and the `CREATE TABLE` statement |
| `list_objects` | Functions, procedures, sequences, types, events and whatever else a database of that server holds |
| `get_definition` | The statements that create a table, view, routine or other object |
| `query` | Runs SQL and returns rows as JSON, with a row limit and, on PostgreSQL and SQLite, a read-only option |
| `explain` | The server's query plan, on every kind of server; measured (`analyze`) on PostgreSQL and SQL Server |

It works with every kind of server BetterMyAdmin connects to. Each server lists the tools and
arguments it has.

Connect Claude Code with a `.mcp.json` in your project:

```json
{
  "mcpServers": {
    "bettermyadmin": {
      "type": "http",
      "url": "https://bma.example.com/api/agent/v1/servers/1/mcp",
      "headers": { "Authorization": "Basic <base64 of user:password>" }
    }
  }
}
```

- **Same rules as people.** Each request signs in as its own database user: a MySQL user, a
  PostgreSQL role, a SQL Server login. The usual login checks apply (AllowDeny, AllowRoot, the
  failed-login limiter), and the database server's grants decide what an agent can see and
  change. There is no shared account. On SQLite, which has no accounts, the access rules of the
  configuration decide per person.
- **Read-only when you ask.** With `read_only: true`, PostgreSQL runs the query in a read-only
  transaction and SQLite with `query_only`, so the server itself refuses every change.
- **No new exposure.** It uses the same port and the same authentication as the UI. It works
  with HTTP Basic, a configured user, or a single sign-on module such as Cloudflare Access with
  service tokens or OpenID Connect bearer tokens. Requests from other websites are refused.
- **Exact values.** Numbers come back exactly as the server sent them, `NULL` as `null`, and
  binary values as base64.

Scripts can call the same operations as plain JSON at `/api/agent/v1/servers/1/…`. See
[AI agents and scripts](https://cb-sigma.github.io/better-myadmin/agents.html) for details.

## Learn more

- **[Installation](https://cb-sigma.github.io/better-myadmin/setup.html)**: Docker, Docker Compose, running from a checkout, and reverse proxies
- **[Configuration](https://cb-sigma.github.io/better-myadmin/config.html)**: every directive, configuration files, `BMA__*` environment variables, Redis sessions
- **Single sign-on**: [with OpenID Connect](https://cb-sigma.github.io/better-myadmin/signon_oidc.html) (Keycloak, Okta, Google, Authentik, Zitadel, …) and [with Microsoft Entra ID](https://cb-sigma.github.io/better-myadmin/signon_entra.html): people log in at your identity provider and get a database login of their own on MySQL, MariaDB, PostgreSQL and SQL Server
- **[Migrating from phpMyAdmin](https://cb-sigma.github.io/better-myadmin/setup.html#manually-creating-the-file)**: `bettermyadmin import-pma-config config.inc.php`
- **[AI agents and scripts](https://cb-sigma.github.io/better-myadmin/agents.html)**: the MCP server and the JSON API
- **[Security](docs/architecture/07-security.md)**: put it behind TLS and a configuration file before exposing it
- **[How parity is measured](docs/parity.md)**: inventories, golden tests against a live phpMyAdmin, daily upstream tracking
- **[Development](docs/architecture/14-development-setup.md)**: building, testing and releasing

## License

GPL-2.0-only, the same licence as phpMyAdmin, from which BetterMyAdmin is derived. See [LICENSE](LICENSE), and [NOTICE](NOTICE) for what comes from phpMyAdmin and the people it credits.

<sub>BetterMyAdmin is an independent project and is not affiliated with or endorsed by the phpMyAdmin project. The name "phpMyAdmin" is used only to describe compatibility.</sub>
