.. _sqlserver:

SQL Server
==========

A BetterMyAdmin server can be a Microsoft SQL Server, next to MySQL, MariaDB,
PostgreSQL and SQLite servers in the same installation. You can browse a SQL
Server and edit its rows, run T-SQL with ``GO`` batches and query plans,
create and alter its objects through forms and the Designer, manage logins,
users, roles and permissions, export and import, run SQL Server Agent jobs,
and use the administration pages (status, monitor and advisor, sessions,
configuration, maintenance), with the same shell as on a MySQL server. SQL
Server support is **stable** since 1.5.0; what a MySQL server has and a SQL
Server does not is listed under :ref:`sqlserver-pages`. Nothing changes for an
installation that configures no SQL Server.

.. _sqlserver-versions:

Supported versions
------------------

SQL Server 2017, 2019, 2022 and 2025 are tested, on Linux containers. The
queries BetterMyAdmin sends to read the catalogue keep to what SQL Server 2012
has, so 2012 to 2016 are expected to work and are not tested; an older server
is refused at login with a message that says so. Azure SQL Database and Azure
SQL Managed Instance are not tested.

.. _sqlserver-config:

Configuring a SQL Server
------------------------

A server is a SQL Server when its
:config:option:`$cfg['Servers'][$i]['engine']` is ``'mssql'``. The port
defaults to 1433.

.. code-block:: json

    {
      "Servers": [
        { "host": "mysql.internal", "verbose": "MySQL" },
        {
          "engine": "mssql",
          "host": "sql.internal",
          "verbose": "SQL Server",
          "encrypt": "mandatory",
          "ssl_ca": "/etc/ssl/certs/internal-ca.pem"
        }
      ]
    }

The directives of their own are
:config:option:`$cfg['Servers'][$i]['default_database']`,
:config:option:`$cfg['Servers'][$i]['encrypt']`,
:config:option:`$cfg['Servers'][$i]['trust_server_certificate']`,
:config:option:`$cfg['Servers'][$i]['host_name_in_certificate']`,
:config:option:`$cfg['Servers'][$i]['application_name']` and
:config:option:`$cfg['Servers'][$i]['show_system_objects']`. The shared ones
keep their meaning (``host``, ``port``, ``ssl_ca``, ``auth_type``, ``user``,
``password``, the sign-on directives, ``verbose``, ``AllowNoPassword``,
``AllowDeny``); the directives only MySQL has are ignored.

Connections are encrypted and the server's certificate is verified by
default. A server with a self-signed certificate needs either ``ssl_ca``
naming the authority or ``trust_server_certificate: true`` (the connection is
then encrypted but the server is not authenticated).

In the container image, ``BMA_ENGINES`` takes ``mssql`` for a server of
``BMA_HOSTS``; its other settings go in ``BMA__Servers__<n>__…`` variables or
a configuration file (:ref:`docker-custom`).

.. _sqlserver-login:

Logging in
----------

Only **SQL Server logins** (a user name and a password) are supported.
Windows, Kerberos and Microsoft Entra ID sign-in and Always Encrypted are not.
The login form, HTTP Basic, ``config`` and sign-on modes work as for the other
engines. The sign-on helper creates SQL logins as it does MySQL and
PostgreSQL accounts, when the creator account has ``ALTER ANY LOGIN``
(``securityadmin`` or ``sysadmin``): the login is made with the derived
password and ``CHECK_POLICY = OFF`` (the derived password is long and random,
and must not expire under the person), and, when the server's configured
database is not a system database, gets a user there without roles. Ending a
timed grant disables the login and ends its sessions. A Windows or Entra login
or a server role of the same name is never changed. People can sign in with
Microsoft Entra ID through BetterMyAdmin's sign-on, which then makes such a
SQL login for them (:ref:`signon-entra`); SQL Server itself still sees a SQL
login.

.. _sqlserver-pages:

What you can do
---------------

* The navigation tree: databases, schemas, tables, views, procedures,
  functions, triggers, synonyms and user-defined types; system objects with
  ``show_system_objects``. A synonym of a table or view is browsed as its
  target.
* Structure and Definition pages: columns with identity, computed and
  ``rowversion`` columns marked, keys, indexes, foreign keys and triggers;
  the ``CREATE`` statements of tables, views, routines, triggers, types and
  synonyms.
* Browsing with filters, sorting and paging. A table without a key is browsed
  and edited by the values of its columns, one row at a time; sort it to page
  through it in a stable order.
* Editing in the grid, the insert form and deleting rows, where the login has
  the permission and the database is not read-only; views are browsed only.
  An identity column is left to the server unless you tick it to give a value
  (``SET IDENTITY_INSERT``). A table with a ``rowversion`` column is changed
  only if the row was not changed meanwhile; otherwise the row says so and
  offers to reload it or to save anyway. A cell is saved when you press
  Enter, unless :config:option:`$cfg['SaveCellsAtOnce']` collects the edits
  until **Save** (see *Editing* in :doc:`postgresql`).
* The SQL page with T-SQL highlighting and completion. A script is cut at
  ``GO`` lines as sqlcmd does (``GO 5`` runs a batch five times); each batch
  has a panel with **Results**, every result set in a grid of its own, and
  **Messages**, with row counts, ``PRINT`` output and every error under its
  ``Msg …, Level …, State …, Line …`` heading, marked on its line in the
  editor. A script goes on after a failed batch unless *Continue after an
  error* is unticked. A tab keeps its own connection, with its transaction,
  ``SET`` options and temporary tables; **Stop** cancels the running batch
  and keeps the connection. A result is copied, or saved as CSV or JSON.
* Export and import (the Export and Import pages of a database, a schema or
  a table). See :ref:`sqlserver-transfer`.
* Search: objects of a database or schema by a part of their name, and a
  table by example, the result opening in Browse with that filter.
* The Designer of a database or schema: its tables and the foreign keys
  between them as lines. A foreign key is drawn from column to column and
  removed by its line, each after its statement is shown; pages are saved,
  and the diagram is exported as SVG or PNG.
* Forms that create, change and drop: databases, schemas, tables, views,
  procedures, functions, triggers, indexes, constraints, sequences, synonyms
  and user-defined types. Every change shows its statements first, each with
  what it costs; one that loses data waits until you tick that you understood.
  See :ref:`sqlserver-structure`.
* The page of a procedure or function lists its parameters and has an
  **Execute** form. It writes the call for the SQL page: the return value and
  every ``OUTPUT`` parameter come back as a row after the result sets.
* Copying a table (structure, data or both) under a new name, into another
  schema or into another database of the server, from its Operations page.
  A whole database is copied from its own Operations page: SQL Server has no
  statement that copies one, so BetterMyAdmin creates the new database and
  loads the export of the old one into it (see :ref:`sqlserver-transfer`).
* Emptying a table from its Operations page: ``TRUNCATE TABLE``, shown first.
  The identity starts again from its seed, as ``TRUNCATE`` does on SQL Server;
  a table that a foreign key refers to is refused by the server, and nothing
  is removed.
* Find and replace in one text column, with a preview of every value that
  changes. The text is matched as written, whatever the collation of the
  column. Regular expressions are offered on SQL Server 2025 and later.
* Zoom search, and the normalization wizard (1NF to 3NF) on a table.
* Sequences, in the tree, the search and on a page of their own.
* A table without a key that is browsed with no sort order says so above its
  rows: the server may return them in a different order on each page.
* Recent and Favorites above the tree, kept in the browser.
* The same shell as the other servers: Settings, the bottom console, the
  command palette and keyboard shortcuts. In the grid a foreign-key value
  links to the row it refers to, the insert, edit and search forms offer the
  values a key can take, and columns can be hidden and moved, every row shown,
  and selected rows copied or exported as CSV or JSON.
* **Logins and permissions** (Server › User accounts): SQL logins with their
  password, *Enforce password policy* and *Enforce password expiration*
  (``CHECK_POLICY``, ``CHECK_EXPIRATION``), default database, enabled or
  disabled, and the fixed server roles ``sysadmin``, ``dbcreator`` and
  ``securityadmin`` as flags; user-defined server roles and memberships;
  for each login its users in the databases it can reach, with their
  default schema and database roles: a user is added to a database, its
  default schema changed (``ALTER USER … WITH DEFAULT_SCHEMA``), a database
  role given or taken, and the user dropped, from the page of the login. Windows and Microsoft Entra logins and the fixed roles are
  listed and not changed. Changing your own password asks the server with the
  password you signed in with, so a login without ``ALTER ANY LOGIN`` can
  change its own; a password the policy refuses is shown with the server's
  reason. Every change shows its statements first, passwords masked.
* **Privileges** of a database, schema, table, view or routine:
  ``GRANT`` (with ``WITH GRANT OPTION``), ``DENY`` and ``REVOKE``
  to the database's users and roles. A denied privilege is shown as ✗; the
  grant form has a *Deny* column next to *Grant* and *Grant option*. A
  grant or a revoke of a denied privilege replaces the denial; a revoke
  cascades to what was granted on.
* **Server privileges** (User accounts › *Server privileges*): the
  server-level permissions of logins and server roles (``VIEW SERVER
  STATE``, ``ALTER ANY LOGIN``, ``CONTROL SERVER``, …) with grant, grant
  option, deny and revoke, in the same form as the privileges of a table.
* **Jobs** (SQL Server Agent): the jobs with their schedule, steps, owner,
  whether they are enabled and how their last run ended; a job is made with
  its first step and schedule, and steps (T-SQL, CmdExec, PowerShell) and
  schedules (once, every N days, weeks on chosen weekdays or months, at a
  time, repeated every N seconds, minutes or hours, at the Agent's start or
  when the server is idle) are added, changed and removed; a job is enabled,
  disabled, run now and deleted, and its history read step by step. Every
  change shows the ``msdb`` procedures it runs (``sp_add_job``,
  ``sp_add_jobstep``, ``sp_add_jobschedule``, ``sp_update_job``,
  ``sp_start_job``, …). A login sees the jobs ``msdb`` lets it see:
  ``sysadmin`` all of them; a member of ``SQLAgentUserRole`` its own (and
  ``SQLAgentReaderRole`` or ``SQLAgentOperatorRole`` more, as SQL Server
  defines them); a login in none of these roles has no Jobs page.

  **The Agent must be running** for jobs to run on their schedule or be
  started. When it is not, the page says so and still lists and edits
  the jobs. In the SQL Server container images the Agent is off by
  default: set ``MSSQL_AGENT_ENABLED=true`` in the container's environment
  (the repository's ``docker/dev.compose.yml`` does), or on a Linux
  install run ``sudo /opt/mssql/bin/mssql-conf set sqlagent.enabled true``
  and restart SQL Server. On Windows start the *SQL Server Agent* service.
  SQL Server Express has no Agent; the page says so.
* **Status**: version, edition, uptime, sessions and blocking, buffer cache,
  page life expectancy, waits, per-database log use and last backups, the
  most expensive statements (``sys.dm_exec_query_stats``), a live monitor of
  nine charts and an advisor of twenty rules (listed with their thresholds in
  the repository's ``docs/reference/sqlserver-advisor.md``). The counters, statements and advisor need ``VIEW SERVER
  STATE``; without it the page shows what the login can see and says why.
* **Activity**: sessions and requests (``sys.dm_exec_sessions`` and
  ``…_requests``) with their statement, waits and blocking chains, and the
  locks; **Kill** ends a session when the login has ``ALTER ANY
  CONNECTION`` (SQL Server cannot cancel only the statement of another
  session). Without ``VIEW SERVER STATE`` a login sees its own sessions.
* **Configuration**: ``sys.configurations`` with each option's range and
  whether it needs a restart; a change runs ``sp_configure`` and
  ``RECONFIGURE`` with ``ALTER SETTINGS``. Advanced options are offered when
  *show advanced options* is on. Database options (recovery model,
  compatibility level, page verify, snapshot isolation, auto statistics,
  auto close and shrink, read only, …) are changed with ``ALTER DATABASE …
  SET``.
* **Maintenance** (Operations of a database or table): rebuild or reorganize
  indexes (with fill factor, ``ONLINE`` on editions that have it, sort in
  tempdb, MAXDOP), ``UPDATE STATISTICS`` (full scan, sample, resample) and
  ``sp_updatestats``, ``DBCC CHECKDB`` and ``CHECKTABLE``, and shrinking a
  database; the indexes are listed with their fragmentation.
* **Query plans**: the estimated plan (``SHOWPLAN_XML``) and the actual plan
  (``STATISTICS XML``) of a statement, drawn as a tree of operators with
  their costs, rows, seek predicates, warnings and missing indexes. The actual
  plan runs the statement in a transaction that is rolled back. Showing a plan
  needs ``SHOWPLAN`` in the database.

Not yet: editing a result of the SQL page, Agent alerts, operators and
proxies, creating Windows and Microsoft Entra logins from a form (they are
listed, and exported), searching the data of a whole database, and a map or a
shape editor for the spatial types (``geometry`` and ``geography`` are read
and edited as their text, ``POINT (1 2)``).

.. _sqlserver-transfer:

Export and import
-----------------

**Export** writes a database, some of its schemas or some of its objects as a
T-SQL script whose batches are separated by ``GO`` lines, the form sqlcmd and
SQL Server Management Studio read. The script creates, in this order: the
schemas, the user-defined types (alias and table types), the sequences, the
synonyms, the tables, views, functions and procedures (each after the objects
it depends on), then loads the rows, then creates the indexes, the foreign
keys and the triggers, so that loading the rows fires no trigger and checks
no reference. The statements of each object are those of its Definition page.
A table exported on its own comes with its triggers.

The rows are ``INSERT`` statements naming their columns; identity values are
kept with ``SET IDENTITY_INSERT`` and the identity goes on from where it was
(``DBCC CHECKIDENT … RESEED``), and so does a sequence (``ALTER SEQUENCE …
RESTART``, SQL Server 2017 and later). Computed and ``rowversion`` columns
and the period columns of a temporal table are left out: the server fills
them. Values are written so that they read back exactly under any language
and ``DATEFORMAT``: ``float`` and ``real`` with 17 digits, ``decimal`` and
``money`` with all their digits, binary values in hexadecimal, dates in ISO
8601 with every fractional digit, strings as Unicode constants (a NUL
character included), ``sql_variant`` with its base type, and ``hierarchyid``,
``geometry`` and ``geography`` as their bytes. Where the database allows
snapshot isolation, the whole export reads one snapshot.

The options: structure and data, structure only or data only; ``DROP``
before each object is created (foreign keys first); keeping identity values;
rows per ``INSERT`` (at most 1000) and rows per batch; and, for data only,
emptying the tables first (``DELETE``, the tables of references last) and
disabling the tables' triggers while the rows load. The file can be
compressed (gzip, zip) as for the other servers. Not written: the users,
roles and permissions of the database, extended properties, CLR assemblies and their types
and routines, the indexes of views, columnstore, XML, spatial and full-text
indexes, partitioning, and the history table of a temporal table; the script
says where it leaves something out, in a ``-- Warning:`` comment.

**Import** runs a script batch by batch as it arrives, cut at ``GO`` lines
as sqlcmd cuts it: ``GO 5`` runs a batch five times, ``GO 0`` not at all, a
``GO`` inside a string or a block comment is text of the batch. A file in
UTF-8, or in UTF-16 with a byte order mark (as Management Studio saves
scripts), is read; sqlcmd's own commands (``:r``, ``:setvar``) and
``$(variables)`` are not. The import stops at the first batch that fails,
or goes on when asked, and each error says on which line of the file its
batch starts. A batch that is only ``USE`` of another database is refused
unless *Ignore USE* is ticked (the import stays in the database it was
started in).

Transactions: without *one transaction*, each batch is committed as it runs,
unless the script opens a transaction of its own; what ran before a failure
stays. With *one transaction*, the import begins a transaction, stops at the
first error and rolls everything back; otherwise it commits at the end.
``SET XACT_ABORT`` is left as the script sets it. Statements SQL Server does
not run inside a transaction (``CREATE DATABASE``, ``BACKUP``, …) fail there.

**CSV and tab-separated text** move the rows of a table, or of one
``SELECT``, both ways. An import into a table runs in one transaction: a row
the table does not take stores nothing, or, with *skip*, a row whose key is
already there is passed over. Binary, ``hierarchyid`` and spatial values are
written and read as ``0x…`` hexadecimal.

**Logins and server roles** (Export at the level of the server): one script
of the logins (SQL, Windows and Microsoft Entra), the user-defined server
roles and their members, and the server permissions (``GRANT``, ``DENY``),
to load into ``master`` of another server. A SQL login keeps its password
hash and its SID (``WITH PASSWORD = 0x… HASHED, SID = 0x…``), so the users of
a database restored there find their login again. Reading the hashes needs
``CONTROL SERVER``; without it, or with *Password hashes* unticked, a SQL
login is made disabled with a random password, and the script says so.
``sa`` and the server's own logins are left out. Every login and role is
made only where the server does not have it, so the script can be loaded
twice.

A query that draws from a sequence (``NEXT VALUE FOR``) runs on the SQL page
as written, without the page's row limit or sort: SQL Server takes no
``ORDER BY`` or ``OFFSET`` around it, and each run draws new numbers.

Out of scope: replication (publications, subscriptions, the
distributor) and availability groups. They are configured once per
installation with SQL Server's own tools, and their pages are shown as
not available for a SQL Server.

The :ref:`agent API and MCP server <agents>` serve SQL Server: an agent signs
in as a login, and that login's permissions decide. Query plans are offered
there (estimated and actual, as on the Explain page); read-only queries are
not, because SQL Server has no read-only transaction.

.. _sqlserver-structure:

Changing structure
------------------

SQL Server ties more to a column than its type, and BetterMyAdmin writes what
the change needs around it. The preview shows all of it, and it runs in one
transaction: a statement that fails leaves the table as it was.

* A default is a constraint with a name. Changing the type of a column that
  has one drops the constraint and adds it again under the same name.
* Keys, indexes, checks, foreign keys and computed columns that use a column
  whose type or name changes are dropped before the change and created again
  after it, with their comments.
* A column is renamed with ``sp_rename``; so are tables, indexes and
  constraints. A view, procedure, function or trigger is kept as the
  statement that made it, and the name in that statement follows the form.
* What SQL Server does not allow is refused before anything runs, with the
  reason: making a column an identity or taking that away, changing the seed
  of an identity, turning a column into a computed one or back, changing a
  ``rowversion`` column, and dropping a column that a computed column you keep
  still uses.
* A statement about a database (create, rename, drop) runs alone and cannot
  be rolled back. Renaming or dropping a database closes BetterMyAdmin's own
  idle connections to it first; the server still refuses while someone else
  is connected.
* Comments are the extended property ``MS_Description``, the one SQL Server
  Management Studio shows.

A copy of a table keeps its columns, identity, defaults, keys, indexes and
checks; names that must be unique in the schema get the new table's name.
Foreign keys are copied when you ask for them, triggers only on request, and
into another database only what does not point outside the table.

Bookmarks, preferences and tracking
-----------------------------------

SQL Server has no configuration storage, and BetterMyAdmin creates nothing
in your databases. Bookmarks, saved preferences, the kept query history,
two-factor authentication, central columns, transformations and tracking
are kept in BetterMyAdmin's own store, per login: see :ref:`local-store`.
Tracking records the changes of rows made in the grid and the insert form,
and the statements typed on the SQL page that change a tracked table.
