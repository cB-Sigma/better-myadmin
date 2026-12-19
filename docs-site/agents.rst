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
    returns ``{user, password}``, or ``null`` when the request has none. With OpenID Connect, a
    bearer token of the provider signs on as a person or as a machine client
    (:ref:`signon-oidc-agents`, and :ref:`signon-entra-agents` for Microsoft Entra ID).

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
    What this server has: ``{"label", "accounts", "schemas", "querySchema", "readOnly",
    "explain", "analyze", "kinds", "objectKinds", "definitions"}``. ``schemas`` says whether
    tables live in schemas inside a database, ``querySchema`` whether ``/query`` and ``/explain``
    take a schema, ``readOnly`` whether a query can be run read-only, ``analyze`` whether a plan
    can be measured, ``kinds`` what ``/tables`` lists, ``objectKinds`` what ``/objects`` lists
    and ``definitions`` whether ``/definitions`` exists.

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
    constraints), ``indexes`` and ``create``, the statement that makes the table, where the
    server has one. On every server: ``foreignKeys`` (each with its columns and the table and
    columns it points to) and ``referencedBy`` (the foreign keys of other tables that point
    here), ``checks``, and ``triggers`` (name, timing, events, and ``definition``, the statement
    that creates the trigger). A database server shows triggers to the users it chooses: MySQL
    lists none to a user without the ``TRIGGER`` privilege on the table, and MariaDB names them
    with ``definition`` ``null``. On a server with schemas, name the schema with
    ``/databases/<db>/schemas/<schema>/tables/<table>`` (or ``?schema=``); without it the table
    is looked for in every schema, and a name that two schemas have is refused with the list
    of them.

``GET /databases/<db>/objects``
    What a database holds beside its tables and views: ``{"objects": [{"name", "kind",
    "comment"}]}``, with ``schema`` on a server with schemas, ``owner`` where objects have one
    and ``notes`` for what the server says of one (an event that is disabled, a type that is an
    enumeration). The kinds are the server's ``objectKinds``: functions, procedures and events on
    MySQL; sequences, functions, procedures and types on PostgreSQL; procedures, functions,
    triggers, sequences, synonyms and types on SQL Server. ``?kind=`` lists one kind, and
    ``/databases/<db>/schemas/<schema>/objects`` (or ``?schema=``) one schema. A SQLite file
    holds tables and views only, so a SQLite server has no ``/objects`` (``404``,
    ``UNSUPPORTED``); the triggers and indexes of a table are in its description. The list is
    what the database server shows the user: SQL Server, for one, lists a routine only to a
    login with a permission on it.

``GET /databases/<db>/definitions/<kind>/<name>``
    The statements that make one object, as the server's own Export writes them:
    ``{"database", "kind", "name", "definition"}``, with ``schema`` on a server with schemas and
    ``warnings`` when something could not be written. ``<kind>`` is one of ``kinds`` or
    ``objectKinds`` (``table``, ``view``, ``function``, …). Name the schema with
    ``/databases/<db>/schemas/<schema>/definitions/<kind>/<name>`` (or ``?schema=``); without it
    the object is looked for in every schema and must be in one only. PostgreSQL lists a routine
    with its arguments, as ``twice(n integer)``, because several routines can share a name: give
    that, or the name alone when only one routine has it. On SQL Server the statements are
    batches separated by ``GO``. The database server decides what the user may read: MySQL
    returns an empty definition with a warning for a routine the user may run and not read, and
    SQL Server leaves out the expressions of a table (defaults, checks, computed columns) for a
    login without ``VIEW DEFINITION`` and says so in ``warnings``.

``POST /query`` ``{"sql": "...", "db": "...", "maxRows": 100}``
    Runs the SQL like the SQL box: split into statements, ``db`` as the database, a ``SELECT``
    without a limit of its own limited to ``maxRows`` rows (default
    :config:option:`$cfg['MaxRows']`, at most 10000; ``truncated`` says when there were more).
    Execution stops at the first failing statement. Each statement comes back with ``columns``
    and ``rows``, or ``affectedRows``, or its ``error``. Values are strings exactly as the server
    sent them (``DECIMAL`` and ``BIGINT`` keep every digit), ``NULL`` is ``null``, and binary
    values are ``{"base64": "..."}``. ``insertId`` is the identity of an inserted row where
    the server reports one (MySQL, MariaDB, and SQLite's rowid); on PostgreSQL and SQL Server
    use ``RETURNING`` or ``OUTPUT``. On MySQL, ``DROP DATABASE`` is refused unless
    :config:option:`$cfg['AllowUserDropDatabase']`.

    On SQL Server the SQL is a script of batches separated by ``GO``, as in ``sqlcmd``: each
    batch is one entry of the answer, a variable ends with its batch, and a batch that returned
    several results has the last in ``columns`` and ``rows`` and the ones before it in
    ``earlier``. ``messages`` has what the server said (``PRINT``, row counts, errors) in its
    order.

    ``"schema": "..."`` (PostgreSQL)
        The schema that names without one are looked up in first. SQL Server and SQLite decide
        this themselves (the login's default schema; ``temp``, then ``main``) and no request can
        change it, so they refuse the member: write ``schema.table`` in the SQL.

    ``"readOnly": true`` (PostgreSQL and SQLite)
        The server refuses every change. See :ref:`agents-read-only`.

    The statements of one request run on one connection, so a transaction can span them. On
    PostgreSQL, SQL Server and SQLite a transaction the request leaves open is rolled back, and
    a setting it changed does not reach the next request.

``POST /explain`` ``{"sql": "...", "db": "..."}``
    The server's plan of one statement. On MySQL, the rows of ``EXPLAIN``. On the other servers
    the plan as a tree: ``{"format": "tree", "plan": {"type", "target", "cost", "rows",
    "children", …}, "planningMs", "executionMs"}``. A number the server did not give is ``null``.

    PostgreSQL
        ``EXPLAIN``. Takes ``"schema"``.
    SQL Server
        The estimated plan (``SET SHOWPLAN_XML``), which needs the ``SHOWPLAN`` permission in the
        database.
    SQLite
        ``EXPLAIN QUERY PLAN``: the steps SQLite will take, each in its own words (``SCAN
        orders``, ``SEARCH customers USING INTEGER PRIMARY KEY (rowid=?)``). SQLite estimates
        no costs and no row counts, so those are ``null``. One ``SELECT``, ``VALUES``,
        ``INSERT``, ``REPLACE``, ``UPDATE`` or ``DELETE`` can be planned; nothing runs, and a
        file the person may only read is planned like any other.

    ``"analyze": true`` (PostgreSQL and SQL Server)
        Runs the statement to measure it (``EXPLAIN ANALYZE``; the actual plan of
        ``SET STATISTICS XML``) and rolls back what it changed. SQLite has no measured plan and
        MySQL's is not offered here: both refuse the member, and never answer with the unmeasured
        plan in its place.

For example::

    curl -u 'reporter:secret' -H 'Content-Type: application/json' \
      -d '{"sql": "SELECT COUNT(*) FROM orders", "db": "shop"}' \
      https://bma.example.com/api/agent/v1/servers/1/query

MCP
---

``POST /api/agent/v1/servers/<n>/mcp`` is an MCP server (Streamable HTTP transport, JSON
responses, no session). Its tools are ``list_databases``, ``list_schemas``, ``list_tables``,
``describe_table``, ``list_objects``, ``get_definition``, ``query`` and ``explain``, with the
API's answers as their results. A server lists the tools and the arguments it has:
``list_schemas`` and the ``schema`` argument where there are schemas, ``list_objects`` where a
database holds more than tables and views (its ``kind`` argument lists the kinds of that server),
``get_definition`` where the server writes definitions, ``read_only`` on ``query`` where a query
can be run read-only, ``explain`` where the server has query plans and its ``analyze`` argument
where a plan can be measured. A tool, an argument or a value of ``kind`` that a server does not
list is an error of the protocol (``-32602``), not a silent no-op. Every tool except ``query``
(and ``explain`` with ``analyze``) only reads. For Claude Code, add it to the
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

    On MySQL and MariaDB, ``START TRANSACTION READ ONLY`` ends at the first statement that
    commits: a ``CREATE TABLE`` inside it runs, and so does a ``CALL`` of a procedure that
    commits and then inserts (on MySQL 8.4 the row is there afterwards). The session's
    ``transaction_read_only`` and the server's ``read_only`` are settings the statement, or a
    user with the privilege, changes back. SQL Server has no read-only transaction at all; a
    database can be read-only only for everyone, and ``ApplicationIntent=ReadOnly`` routes to a
    replica where there is one and protects nothing where there is none. Telling a reading
    statement from a changing one by its text is a guess about a language BetterMyAdmin does not
    run (a function that writes, a ``WITH`` clause that deletes), so it is not done.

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
   * - ``describe_table`` with foreign keys, checks and triggers
     - yes
     - yes
     - yes
     - yes
   * - ``list_schemas``, ``schema`` where a table is named
     - no
     - yes
     - yes
     - yes (``main``)
   * - ``list_objects``
     - functions, procedures, events
     - sequences, functions, procedures, types
     - procedures, functions, triggers, sequences, synonyms, types
     - no: a file holds tables and views
   * - ``get_definition``
     - yes
     - yes
     - yes
     - yes
   * - ``schema`` on ``query`` and ``explain``
     - no
     - yes
     - no: the login's default schema decides
     - no: SQLite's own order decides
   * - ``read_only``
     - no
     - yes
     - no
     - yes
   * - ``explain``
     - yes
     - yes, with ``analyze``
     - yes, with ``analyze``
     - yes (``EXPLAIN QUERY PLAN``)
   * - Several statements in ``query``
     - yes
     - yes
     - yes, and ``GO`` batches
     - yes
   * - Column ``type`` in a result
     - the protocol's type number
     - the type name
     - the type name
     - the declared type

On PostgreSQL, a request without ``db`` runs in the server's
:config:option:`$cfg['Servers'][$i]['maintenance_db']`; on SQL Server, in
:config:option:`$cfg['Servers'][$i]['default_database']` (``master`` unless set); on MySQL, with
no database selected. On SQLite a request without ``db`` has no database file, so name one. ``only_db``, ``hide_db`` and
``AllowUserDropDatabase`` are read on MySQL and MariaDB servers only: on the other servers what an
agent sees and may drop is what the database server grants its user.
