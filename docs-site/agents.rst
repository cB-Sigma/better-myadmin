.. _agents:

AI agents and scripts
=====================

BetterMyAdmin has a small JSON API and an `MCP <https://modelcontextprotocol.io>`_ endpoint for
programs that do not need the web interface: AI agents (Claude Code, Claude Desktop, Cursor, …),
scripts and CI jobs. Both are off until :config:option:`$cfg['AgentApi']` is set to ``true``.

They serve every kind of server BetterMyAdmin connects to: MySQL and MariaDB, PostgreSQL,
SQL Server and SQLite. What a server offers differs a little by its kind (see
:ref:`agents-engines`); a client can ask the server itself with ``GET /api/agent/v1/servers/<n>``.

Every request carries its own credentials; there is no session and no CSRF token. A request
signs in as a database user of that server (a MySQL user, a PostgreSQL role, a SQL Server login),
as people do when they log in, and that user's privileges decide what it can see and change.
BetterMyAdmin never uses an account of its own for an agent. The login rules apply as for a login:
:config:option:`$cfg['Servers'][$i]['AllowDeny']['rules']`,
:config:option:`$cfg['Servers'][$i]['AllowRoot']` (on PostgreSQL and SQL Server it refuses every
superuser or ``sysadmin``, whatever its name),
:config:option:`$cfg['Servers'][$i]['AllowNoPassword']` and the failed-login limiter.

How a request authenticates depends on the server's
:config:option:`$cfg['Servers'][$i]['auth_type']`:

``cookie``, ``http``
    HTTP Basic with the database user and password (``Authorization: Basic …``). A request
    without them gets ``401`` with ``WWW-Authenticate: Basic``.
``config``
    The configured user; the request needs no credentials. Protect such a server's address as
    you would its web interface.
``signon``
    The :config:option:`$cfg['Servers'][$i]['SignonPage']` module's ``agentCredentials`` export,
    which reads the credentials from the request (for example a single sign-on proxy's header) and
    returns ``{user, password}``, or ``null`` when the request has none.

A SQLite server has no accounts. Who the request is decides which database files it sees and which
it may change, by the same :ref:`access rules <sqlite-allow>` as in the browser: with
:config:option:`$cfg['Servers'][$i]['login_server']`, the HTTP Basic name and password are checked
by that server and the person is that user; with ``signon``, ``agentCredentials`` returns
``{user, password, person: {email, groups}}`` and the rules read the e-mail address and the
groups; with ``config`` and ``single_user``, it is the configured user.

Requests from a web page of another site are refused (an ``Origin`` header of another host), and a
``POST`` must be ``Content-Type: application/json``: browsers send HTTP Basic credentials and a
sign-on proxy's cookie on their own, so this keeps other sites from using them.

The API
-------

All paths are below ``/api/agent/v1/servers/<n>``, where ``<n>`` is the server's number (``1`` for
the first). Answers are JSON; errors are ``{"error": {"code": …, "message": …}}`` with an HTTP
status. A database server's own error adds its code and SQLSTATE (``errno`` and ``sqlstate`` on
MySQL; ``kind``, ``sqlState``, ``detail`` and ``hint`` on the other servers). A member of a request
body that the API does not know, and an option this kind of server does not have, are refused
(``400``, or ``404`` with the code ``UNSUPPORTED``); they are never ignored.

``GET`` of that path itself
    What this server has: ``{"label", "accounts", "schemas", "readOnly", "explain", "analyze",
    "kinds"}``. ``schemas`` says whether tables live in schemas inside a database, ``readOnly``
    whether a query can be run read-only, ``kinds`` what ``/tables`` lists.

``GET /databases``
    ``{"databases": [...]}``: the databases the user may see. On MySQL, after
    :config:option:`$cfg['Servers'][$i]['only_db']` and :config:option:`$cfg['Servers'][$i]['hide_db']`.
    On SQLite, the database files the person may open.

``GET /databases/<db>/schemas``
    Servers with schemas only. ``{"schemas": [{"name", "owner", "comment"}]}``, without the system
    schemas.

``GET /databases/<db>/tables``
    ``{"tables": [{"name", "type", "rows", "comment"}]}``: tables and views (on PostgreSQL also
    materialized views, foreign tables and partitioned tables). ``rows`` is the server's estimate.
    On MySQL each has its storage ``engine``. On a server with schemas each has its ``schema``,
    and the list covers every schema; ``/databases/<db>/schemas/<schema>/tables`` (or
    ``?schema=``) lists one.

``GET /databases/<db>/tables/<table>``
    On MySQL: the columns (name, type, nullable, key, default, extra, collation, comment), the
    indexes and the ``CREATE TABLE`` statement. On the other servers: ``columns`` (name, type,
    nullable, default, generated, identity, comment), ``primaryKey``, ``keys`` (unique
    constraints), ``indexes``, ``foreignKeys`` and ``referencedBy`` (the foreign keys of other
    tables that point here), ``checks``, and ``create``, the statement that makes the table,
    where the server has one. On a server with schemas, name the schema with
    ``/databases/<db>/schemas/<schema>/tables/<table>`` (or ``?schema=``); without it the table
    is looked for in every schema, and a name that two schemas have is refused with the list
    of them.

``POST /query`` ``{"sql": "...", "db": "...", "maxRows": 100}``
    Runs the SQL like the SQL box: split into statements, ``db`` as the database, a ``SELECT``
    without a limit of its own limited to ``maxRows`` rows (default
    :config:option:`$cfg['MaxRows']`, at most 10000; ``truncated`` says when there were more).
    Execution stops at the first failing statement. Each statement comes back with ``columns``
    and ``rows``, or ``affectedRows``, or its ``error``. Values are strings exactly as the server
    sent them (``DECIMAL`` and ``BIGINT`` keep every digit), ``NULL`` is ``null``, and binary
    values are ``{"base64": "..."}``. On MySQL, ``DROP DATABASE`` is refused unless
    :config:option:`$cfg['AllowUserDropDatabase']`.

    ``"schema": "..."`` (servers with schemas)
        The schema that names without one are looked up in.

    ``"readOnly": true`` (PostgreSQL and SQLite)
        The server refuses every change. See :ref:`agents-read-only`.

    The statements of one request run on one connection, so a transaction can span them. On
    PostgreSQL, SQL Server and SQLite a transaction the request leaves open is rolled back, and
    a setting it changed does not reach the next request.

``POST /explain`` ``{"sql": "...", "db": "..."}``
    MySQL and PostgreSQL. The server's plan of one statement: on MySQL the rows of ``EXPLAIN``, on
    PostgreSQL the plan as a tree (``plan``, with ``planningMs`` and ``executionMs``). PostgreSQL
    takes ``"schema"`` and ``"analyze": true``, which runs the statement to measure it and rolls
    back what it changed.

For example::

    curl -u 'reporter:secret' -H 'Content-Type: application/json' \
      -d '{"sql": "SELECT COUNT(*) FROM orders", "db": "shop"}' \
      https://bma.example.com/api/agent/v1/servers/1/query

MCP
---

``POST /api/agent/v1/servers/<n>/mcp`` is an MCP server (Streamable HTTP transport, JSON
responses, no session). Its tools are ``list_databases``, ``list_schemas``, ``list_tables``,
``describe_table``, ``query`` and ``explain``, with the API's answers as their results. A server
lists the tools and the arguments it has: ``list_schemas`` and the ``schema`` argument where there
are schemas, ``read_only`` on ``query`` where a query can be run read-only, ``explain`` where the
server has query plans. A tool or an argument a server does not list is an error, not a silent
no-op. For Claude Code, add it to the
project's ``.mcp.json``:

.. code-block:: json

    {
      "mcpServers": {
        "bettermyadmin": {
          "type": "http",
          "url": "https://bma.example.com/api/agent/v1/servers/1/mcp",
          "headers": { "Authorization": "Basic cmVwb3J0ZXI6c2VjcmV0" }
        }
      }
    }

Behind Cloudflare Access (the signon setup of the ``phpmyadmin-sso`` image), the headers are a
service token's instead: ``"CF-Access-Client-Id"`` and ``"CF-Access-Client-Secret"``. The token
signs on as its own MySQL user (``svc-…``), created without privileges: grant it what the agent
may do.

.. _agents-read-only:

Read-only queries
-----------------

An agent that only means to read should say so: ``"readOnly": true`` on ``/query``, or
``read_only: true`` on the ``query`` tool. The database server then refuses every change, whatever
the statement is and whatever the user may do otherwise. BetterMyAdmin does not decide this by
looking at the SQL.

PostgreSQL
    Each statement runs in a read-only transaction (``BEGIN TRANSACTION READ ONLY``), which is
    rolled back afterwards. An ``INSERT``, ``UPDATE``, ``DELETE``, DDL, a ``WITH`` clause that
    writes and a function that writes all fail with the server's error
    ``cannot execute … in a read-only transaction``, and the statement cannot switch the
    transaction back.
SQLite
    Each statement runs with ``PRAGMA query_only`` on. A ``PRAGMA`` that sets a value,
    ``ATTACH``, ``DETACH`` and ``VACUUM`` are refused as well.
MySQL, MariaDB and SQL Server
    Not offered: these servers have no read-only mode that a statement cannot leave. A request
    that asks for it is refused and nothing runs. Give the agent a user with only the privileges
    it needs (``GRANT SELECT``), which is the right protection on every server.

With ``readOnly``, each statement of the request is on its own: a transaction cannot span them.

.. _agents-engines:

What each kind of server offers
-------------------------------

.. list-table::
   :header-rows: 1

   * -
     - MySQL, MariaDB
     - PostgreSQL
     - SQL Server
     - SQLite
   * - Signs in as
     - the MySQL user
     - the role
     - the login
     - the person (access rules)
   * - ``list_databases``, ``list_tables``, ``describe_table``, ``query``
     - yes
     - yes
     - yes
     - yes
   * - ``list_schemas``, ``schema`` arguments
     - no
     - yes
     - yes
     - yes (``main``)
   * - ``read_only``
     - no
     - yes
     - no
     - yes
   * - ``explain``
     - yes
     - yes, with ``analyze``
     - no
     - no

On PostgreSQL, a request without ``db`` runs in the server's
:config:option:`$cfg['Servers'][$i]['maintenance_db']`. ``only_db``, ``hide_db`` and
``AllowUserDropDatabase`` are read on MySQL and MariaDB servers only: on the other servers what an
agent sees and may drop is what the database server grants its user.
