.. _postgresql:

PostgreSQL
==========

BetterMyAdmin started as a tool for MySQL and MariaDB. It can also be pointed
at PostgreSQL servers, next to MySQL and MariaDB servers in the same
installation. You can browse a PostgreSQL server and edit its rows, run SQL
with transactions, create and alter its objects through forms, manage roles
and privileges, export and import, and use the administration pages (status,
activity, configuration, maintenance, query plans, extensions, replication),
keep bookmarks, preferences, central columns, transformations and tracking,
and use the same shell as on a MySQL server: Settings, the console, the
command palette, keyboard shortcuts, links along foreign keys and the browse
grid's tools. PostgreSQL support is **stable** since 1.4.0; what a MySQL
server has and a PostgreSQL server does not is listed under
:ref:`postgresql-status`.
Nothing changes for an installation that configures no PostgreSQL server.

.. _postgresql-versions:

Supported versions
------------------

PostgreSQL 15, 16, 17, 18 and 19, the majors the PostgreSQL project supports.
Every one of them is tested. Logging in to PostgreSQL 13 or 14 works, but the
reverse-engineered definitions (``CREATE`` statements) are refused there.

.. _postgresql-config:

Configuring a PostgreSQL server
-------------------------------

A server is a PostgreSQL server when its
:config:option:`$cfg['Servers'][$i]['engine']` is ``'postgresql'``. The default,
``'mysql'``, stands for MySQL and MariaDB.

.. code-block:: json

    {
      "Servers": [
        { "host": "mysql.internal", "verbose": "MySQL" },
        { "host": "pg.internal", "verbose": "PostgreSQL", "engine": "postgresql",
          "ssl_mode": "verify-full" }
      ]
    }

The directives every server has keep their meaning: ``host``, ``port`` (5432
when not set), ``socket``, ``auth_type``, ``user``, ``password``, ``verbose``,
the ``ssl`` directives, the sign-on directives, ``AllowNoPassword`` and
``AllowDeny``. Four directives exist for PostgreSQL servers only:

* :config:option:`$cfg['Servers'][$i]['maintenance_db']`: the database the
  login and the server-wide pages connect to (default ``postgres``);
* :config:option:`$cfg['Servers'][$i]['ssl_mode']`: when to use TLS and what to
  verify, with the values of libpq's ``sslmode``;
* :config:option:`$cfg['Servers'][$i]['application_name']`: the name of the
  connections in ``pg_stat_activity``;
* :config:option:`$cfg['Servers'][$i]['show_system_schemas']`: whether
  ``pg_catalog`` and ``information_schema`` are listed;
* :config:option:`$cfg['Servers'][$i]['show_inaccessible']`: whether objects
  the role has no privilege on are listed.

Directives that only make sense for MySQL are ignored on a PostgreSQL server:
the configuration storage (``pmadb`` and its tables, ``controluser``),
``compress``, ``DisableIS``, ``SessionTimeZone`` and the ``tracking_*``
directives.

In the container image the engine is set with ``BMA_ENGINE`` for the one
server of ``BMA_HOST``, or with ``BMA_ENGINES`` for the servers of
``BMA_HOSTS``, in the same order (see :ref:`docker-vars`):

.. code-block:: yaml

    environment:
      BMA_HOSTS: mysql,postgres
      BMA_PORTS: "3306,5432"
      BMA_ENGINES: mysql,postgresql
      BMA_HOST_LABELS: MySQL,PostgreSQL

:file:`docker/examples/mysql-postgresql.compose.yml` in the source tree is a
complete compose file with one server of each kind. The PostgreSQL-only
directives have no variable of their own; set them in a configuration file or
as ``BMA__Servers__2__ssl_mode``.

.. _postgresql-auth:

Logging in
----------

All four authentication modes work: ``cookie``, ``http``, ``config`` and
``signon`` (see :ref:`authentication_modes`). The user is a PostgreSQL role
and the password is checked by the PostgreSQL server, so its
:file:`pg_hba.conf` must accept password logins from BetterMyAdmin's address.

* A refused login shows the server's message and its SQLSTATE (for example
  ``28P01`` for a wrong password), unless
  :config:option:`$cfg['Servers'][$i]['hide_connection_errors']` is set.
* :config:option:`$cfg['Servers'][$i]['AllowRoot']` set to false refuses the
  ``postgres`` role and every other superuser.
* :config:option:`$cfg['Servers'][$i]['AllowNoPassword']` is checked before a
  connection is tried.
* Single sign-on creates PostgreSQL roles the same way it creates MySQL
  accounts, and one sign-on page can serve servers of both kinds (see
  :ref:`signon-pipeline`).

Two-factor authentication and saved user preferences work as on a MySQL
server; they are kept in BetterMyAdmin's own store instead of a
configuration storage (see :ref:`local-store`).

.. _postgresql-together:

MySQL and PostgreSQL together
-----------------------------

One installation serves any mix of servers. The login form and the server
selector list all of them, and show the engine next to a server's name as soon
as more than one engine is configured.

Choosing another server in the selector switches the whole interface to that
server: the navigation tree, the tabs and the pages are those of the server
you chose. Each server has its own login, as servers of one engine do, so the
first switch to a server asks you to log in to it (or signs you on, with
``signon``). Databases of a MySQL server and of a PostgreSQL server are never
listed together, and a query runs on one server.

.. _postgresql-pages:

The pages
---------

The frame is the one MySQL servers have: the navigation tree on the left, the
breadcrumb, a row of tabs and the page. A page that has not been built for
PostgreSQL says "This page is not available for this kind of database
server."

.. _postgresql-tree:

The navigation tree
+++++++++++++++++++

The tree lists the databases you may connect to. A database opens into its
schemas, and a schema into its objects, grouped under a heading per kind with
the number of objects: tables, views, materialized views, foreign tables,
sequences, functions, procedures and types. A level with many entries is
loaded 500 at a time ("Show more"). The system schemas are listed only with
:config:option:`$cfg['Servers'][$i]['show_system_schemas']`, and objects the
role has no privilege on only with
:config:option:`$cfg['Servers'][$i]['show_inaccessible']`.

The search box above the tree finds objects of the current database by a
part of their name and shows the schema of each hit. The tree can be used
from the keyboard: the arrow keys, :kbd:`Home`, :kbd:`End`, :kbd:`Enter` and
:kbd:`Space`.

Server, database and schema
+++++++++++++++++++++++++++

The server's home page shows its version, the role you are logged in as, the
query language and what the connection offers. The **Databases** tab lists
the databases.

A database and a schema each have these tabs:

* **Structure**: the schemas of the database, or the objects of the schema,
  with a filter by name;
* **SQL**: the query page (see :ref:`postgresql-sql`);
* **Search**: finds objects by a part of their name, narrowed to kinds if you
  wish. The text and the kinds are in the address, so a search can be linked
  to;
* **Definition** (schema): the ``CREATE`` statements of the schema.

Tables and views
++++++++++++++++

A table, a view, a materialized view and a foreign table have the tabs
Browse, Structure, SQL, Search, Insert and Definition. A tab you may not use
is left out: there is no Browse tab without ``SELECT`` on the table, and no
Insert tab without ``INSERT``.

**Structure** shows the columns (with a filter over name, type and comment,
and "Copy column names"), indexes, foreign keys with a link to the table they
point to, the tables that reference this one, check constraints, triggers,
the partitions of a partitioned table with their bounds, the tables it
inherits from or that inherit from it, the comment, sizes and the estimated
number of rows. A view shows its query; a materialized view has "Refresh…",
which puts ``REFRESH MATERIALIZED VIEW`` in the query page for you to send.

**Definition** shows the ``CREATE`` statements that would make the object
again, highlighted, with options (for example whether to include ``DROP``
statements), and can copy or download them. BetterMyAdmin writes these
statements itself; ``pg_dump`` is not run and does not need to be installed.

.. _postgresql-browse:

Browsing and editing rows
+++++++++++++++++++++++++

**Browse** shows the rows a page at a time. A click on a column heading
orders by it, a second click reverses the order, a third removes it; with
:kbd:`Shift` a column is added to the order. The filter builder offers, for
each column, the operators that exist for its type, and combines conditions
with "all conditions" or "any condition". The page, the order and the filter
are in the address, so a reload or a link shows the same rows.

Long values are cut in the grid; "Show the whole value" fetches one. Binary
values are shown as a hexadecimal dump and JSON values indented.

.. _postgresql-counts:

*Row counts.* Counting the rows of a large PostgreSQL table reads the whole
table, so BetterMyAdmin does not always do it. It first takes the server's
estimate (the statistics kept by ``VACUUM`` and ``ANALYZE``, or the planner's
estimate when there is a filter). Up to 50,000 rows it then counts exactly;
above that the number is shown as "about N rows (estimated)" with **Count
exactly**, which counts when you ask. An estimate can be far off on a table
that has not been analysed recently.

*Editing.* A double click edits a cell: a choice for booleans and
enumerations, text otherwise, and NULL for a column that allows it. "Add
row" adds a line whose untouched cells take their defaults, and ticked rows
can be deleted after a confirmation. As on a MySQL server, a cell is saved
when you press Enter or leave it with a changed value. When the server
refuses a change, its message, SQLSTATE, detail and hint are shown under the
row concerned and nothing of that save is stored: the cell keeps what you
typed, marked as not saved, until you type a value the server takes, press
**Save** to try again, or **Discard** it. A new row needs several values, so
it waits until you press **Save**. To collect all edits and write them
together, turn on *Grid editing: save all edited cells at once* in Settings,
Main panel, Browse mode (:config:option:`$cfg['SaveCellsAtOnce']`): nothing
is then written until **Save**, and **Preview SQL** shows the statements
first. The same holds for SQLite and SQL Server, and for a result of the SQL
page that can be edited.

*Tables without a key.* A table that has neither a primary key nor a unique
index can still be edited. Its rows are addressed by where they are stored
and by their content, and the page says so above the rows. An edit is
refused when the row has changed in the meantime; reload the page and try
again.

**Insert** is a form with one line per column: leave the default, choose
NULL, or give a value. Enumerations are offered as a choice, and a column
filled by the server (an identity or generated column) is marked.

**Search** is a query by example: fill in the columns to search by, pick an
operator for each, and the result opens in Browse with that filter.

.. _postgresql-sql:

The SQL page
++++++++++++

The editor highlights and completes PostgreSQL's SQL. A script of several
statements is run statement by statement; each statement gets a panel of its
own with its time and its rows, message, notices or error. An error shows
the server's message and SQLSTATE and is marked at its place in the editor.
The run stops at the first error unless "Continue after an error" is ticked.
**Stop** cancels the running statement.

*Transactions.* A tab of the SQL page keeps one connection for as long as it
is open, so ``BEGIN`` in one run and ``COMMIT`` in a later one work, as do
``SET`` and temporary tables. The page shows the state after every run ("No
transaction", "Transaction open", "Transaction failed") and offers **Commit**
and **Rollback** while a transaction is open. Leaving the page closes the
connection, and so does ten minutes without a run: PostgreSQL then rolls an
open transaction back. Do not leave work uncommitted in a tab.

*Results.* A result of a statement that only reads is shown a page at a time
and can be ordered by a column; the statement is sent again for another page
or order. A statement that writes is never sent again. "Count rows" counts
the whole result. A result that comes from one table with a key can be
edited in place, as in Browse.

*Saving and copying.* "Save as…" writes a result as CSV or JSON in the
browser: "this page", or "all rows", which runs the query again and stops at
100,000 rows (the page says so when the result is longer). "Copy rows" puts
the page on the clipboard as tab-separated text, and :kbd:`Ctrl+C` on a cell
copies its value.

*History.* The scripts you ran are listed under the editor, per server and
database, newest first, and a click puts one back in the editor without
running it. The list holds 50 scripts and is kept in this browser only (see
:ref:`postgresql-differences`); "Clear history" empties it.

Sequences, functions and types
++++++++++++++++++++++++++++++

* A **sequence** shows its type, start, increment, bounds, cache, whether it
  cycles, its owner, the column it belongs to and its last value. Reading the
  page does not take a value from the sequence.
* A **function** or **procedure** shows its signature, language, volatility
  and the other properties, its parameters and its source. **Execute** has a
  line per input argument (a value, NULL, or the default) and builds a
  ``SELECT`` or ``CALL`` statement. The statement is put in the SQL page for
  you to send; nothing runs from the function's page. Overloaded functions
  are told apart by their argument lists.
* A **type** shows what it is made of: the labels of an enumeration, the
  attributes of a composite type, the base type, default and constraints of a
  domain, the subtype of a range.

Spatial values (PostGIS)
++++++++++++++++++++++++

In a database where the ``postgis`` extension is installed, ``geometry`` and
``geography`` columns are read as text with their reference system, for
example ``SRID=4326;POINT(2.3522 48.8566)``. Z and M coordinates, empty
values, collections and curves are shown as PostGIS writes them. Nothing is
rounded: a value you read and save again is stored as the same bytes.

* **Visualize GIS data**, above a Browse page or a query result with a spatial
  column, draws the values of the rows shown. Choose the spatial column and a
  column to label the shapes with. Values in EPSG:4326 or EPSG:3857 can be
  drawn on OpenStreetMap. Values in another reference system are converted to
  EPSG:4326 by the server for the drawing; **the stored values are not
  changed**, and the dialog says how many were converted. Curves are drawn as
  short straight segments and Z and M coordinates are left out. Values without
  a reference system, or in one the server does not know, are drawn as plain
  coordinates without the map. TIN, polyhedral surface and triangle values
  are not drawn; the dialog counts them.
* **Editing.** Double-click a cell and type the value as text
  (``SRID=4326;POINT(1 2)``), also in a new row of a table that has no rows
  yet. The server refuses a value of another kind or reference system than
  the column allows, and the message is shown on the row. The cell editor and
  the Insert form have an **Edit/Insert** button that opens the geometry
  editor for two-dimensional points, lines and polygons (and their multiples
  and collections). The value is written in the reference system of the
  column; in the grid, press Enter after **Copy** to keep it. Values with Z or
  M, curves and surfaces are typed as text.
* **Filter.** A spatial column offers *intersects*, *is within*, *contains*,
  *is within a distance of* (a value and a distance, in the units of the
  reference system, or metres for ``geography``) and *bounding box overlaps*.
  The value is written like a cell value.
* **Structure** shows the declared type with its kind and reference system
  (``geometry(Point,4326)``) and the access method of each index (``gist``,
  ``spgist``, ``brin``).

* **Export as GeoJSON.** On the Export page of a table, or with a query,
  choose *GeoJSON*; a query result with a spatial column also has
  *GeoJSON — all rows* in its **Save as…** menu. Each row becomes a feature:
  the spatial column (the first one, or the one named in *Geometry column*) is
  the geometry, the other columns are its properties. Coordinates are
  converted to WGS 84 longitude and latitude (EPSG:4326) for the file only;
  **the stored values are not changed**. Values without a reference system
  (SRID 0), or in one the server does not know, are written as stored, and
  the file's ``warnings`` member says how many there were. Curves are written
  as short straight segments. KML is not offered.

``raster`` and ``topogeometry`` values are made with PostGIS functions, not
typed: their columns are shown *read-only* in the grid, with the reason in the
header's tooltip, and the Insert form does not ask for them. They have no
viewer.

.. _postgresql-forms:

Creating and changing objects
-----------------------------

Objects are created from the page of the schema or database they belong to
(and from the menu of a heading in the navigation tree), and changed from
their own page. There are forms for databases and schemas (create, rename,
change, drop), tables (columns in a grid, constraints, indexes, partitioning
shown), views and materialized views, triggers, rules, row-level security
policies, functions and procedures, enumeration and other types, and
sequences. On a table's Structure page, **Change** opens the form on a column
and **Add column** on a new one.

Every form shows the statements it will run before anything runs, each marked
with what it costs: a change of the catalogue only, a scan of the table, a
rewrite, or a loss of data. A change that loses data (dropping a column, for
example) waits until you tick it. Dropping an object lists what depends on it,
and ``CASCADE`` is a choice. The partition key of a partitioned table is shown
but cannot be changed.

The **Designer** of a database or schema draws its tables, keys and
references (across schemas, names qualified). A foreign key can be drawn from
column to column, or dropped from its line, each after its statement is shown.
Pages of the Designer are saved with where their tables stand, and the
diagram is exported as SVG or PNG.

.. _postgresql-roles:

Roles and privileges
--------------------

:guilabel:`User accounts` at server level lists the roles with what they may
do. A role is created with a password that is never shown; its page changes
its memberships, its stored settings, its password and its name. A role that owns objects is dropped only after they are given away
(``REASSIGN OWNED`` and ``DROP OWNED``, in the database you choose). A role
that may not create roles is not offered to and is told why.

:guilabel:`Privileges` on a database, schema or table grants and revokes,
with or without the grant option, and a schema's page sets **default
privileges** for objects made later. See also :ref:`postgresql-grant-many`.

.. _postgresql-admin:

Administration
--------------

* :guilabel:`Status` (server): a snapshot of the server, one row per database,
  and the statements that took the most time when ``pg_stat_statements`` is
  installed.
* :guilabel:`Activity` (server): the sessions and what they run, with their
  locks; a statement is cancelled or a session ended after a confirmation.
* :guilabel:`Configuration` (server): the settings, with a search; a value is
  set or reset for the whole server (``ALTER SYSTEM``) or stored for one
  database.
* :guilabel:`Operations` (database, schema and table): ``VACUUM``,
  ``ANALYZE`` and ``REINDEX`` with their switches, the statement shown first
  and the server's answer after; the properties, sizes and last maintenance of
  the object. A table is emptied there (``TRUNCATE TABLE``, shown first; the
  identity and serial sequences go on where they were). A table that a foreign
  key refers to is refused by the server, and nothing is removed.
* **Query plans**: from the SQL page, a plan is shown as a tree, with the
  estimates against what happened (``EXPLAIN ANALYZE``) and the raw output.
* :guilabel:`Extensions` (database): what the server offers and what is
  installed, with dependencies; an extension is installed or dropped.
* :guilabel:`Replication` and :guilabel:`Compare`: see :ref:`postgresql-more`.
* :guilabel:`Jobs`, with pg_cron: see :ref:`postgresql-jobs`.

A role that is not a superuser gets the pages its connection can use, and
the server's own refusals where it may not.

.. _postgresql-transfer:

Export and import
-----------------

:guilabel:`Export` of a database, schema or table writes a SQL script (rows as
``COPY`` blocks or ``INSERT`` statements, with switches for ownership,
privileges, comments, ``DROP``/``IF NOT EXISTS``, one transaction, ``ON
CONFLICT DO NOTHING`` and emptying the tables first), or the rows as CSV or
``COPY`` text; tables and query results can also be written as GeoJSON (see
the spatial section above). The file is downloaded, compressed with gzip or
zip when :config:option:`$cfg['GZipDump']` or :config:option:`$cfg['ZipDump']`
allow it, or shown on the page. A server's Export writes its roles and
tablespaces (see :ref:`postgresql-more`).

:guilabel:`Import` reads a SQL script, a dump written by this page or by
``pg_dump`` in plain format included, statement by statement; a statement that
fails is reported with its line and code, and the rest runs when you ask for
it. CSV and ``COPY`` text are read into a table with the file's columns
matched to the table's, a column left out if you wish, and rows already there
passed over on request.

.. _postgresql-grant-many:

Grants on many objects at once
------------------------------

On a schema's :guilabel:`Privileges` page, :guilabel:`Grant on many objects`
grants or revokes the same privileges for the same accounts on many objects
of the schema at once: the schema itself, tables and views, sequences,
functions and procedures, types and domains. Filter the list by kind, tick
objects one by one or all those shown, choose accounts and privileges, then
:guilabel:`Preview SQL`. Only the privileges that every selected kind of
object has are offered (a table and a sequence share ``SELECT`` and
``UPDATE``; a table and a function share none). When every object of a kind
is ticked, the statement names the whole kind (``ALL TABLES IN SCHEMA``),
which also covers objects created since the list was read but not objects
created later; use default privileges for those. All the statements run in
one transaction: if one fails, nothing changes.

.. _postgresql-jobs:

Scheduled jobs (pg_cron)
------------------------

When the `pg_cron <https://github.com/citusdata/pg_cron>`_ extension is
installed, a :guilabel:`Jobs` tab appears at the server level and in the
database that holds pg_cron's jobs (``cron.database_name``, normally
``postgres``). It lists the jobs with their schedule, command, database, user
and whether they are active, and their run history from
``cron.job_run_details``, newest first, 25 runs to a page. A job can be
scheduled (in another database or as another user, if your role may), edited
and unscheduled; each change shows its statement first. A password in a
command or a run message is shown as ``********``; editing such a job leaves
its command as it is unless you type a new one. pg_cron must be in
``shared_preload_libraries``; BetterMyAdmin does not install it.

.. _postgresql-permissions:

Permissions a role needs
------------------------

No superuser is needed, and no extension or helper object is installed in
your databases. BetterMyAdmin reads the system catalogs, which every role may
read, and shows what the role's own privileges allow:

.. list-table::
   :header-rows: 1
   :widths: 40 60

   * - To
     - The role needs
   * - log in
     - ``LOGIN``, and ``CONNECT`` on the database of
       :config:option:`$cfg['Servers'][$i]['maintenance_db']`
   * - see a database in the tree and open it
     - ``CONNECT`` on that database
   * - see a schema in the tree
     - ``USAGE`` on the schema
   * - see a table, a view or a foreign table
     - ``USAGE`` on its schema and any privilege on it or on one of its
       columns
   * - see a sequence, a function or a type
     - ``USAGE`` on its schema and a privilege on it (``EXECUTE`` for a
       function, ``USAGE`` for a type)
   * - browse or search a table
     - ``USAGE`` on its schema and ``SELECT`` on the table
   * - insert, edit, delete rows
     - ``INSERT``, ``UPDATE``, ``DELETE`` on the table
   * - execute a function
     - ``EXECUTE`` on it
   * - read a sequence's last value
     - ``SELECT`` or ``USAGE`` on the sequence

The tree, the search and the completion of the SQL editor show what the role
can use and leave out the rest: a database it cannot connect to, a schema
without ``USAGE``, an object it holds no privilege on. The server's own
privilege functions decide, so ownership, membership in a group role and a
grant on a single column all count, and a superuser sees everything. A table
with a grant on some columns is listed, and the completion offers those
columns. With :config:option:`$cfg['Servers'][$i]['show_inaccessible']` every
name is listed, as ``psql`` does: the catalogs of PostgreSQL are readable by
every role, so this is a matter of a tidy tree and not a security boundary.
What a role may not do with an object it sees is either left out (tabs, the
edit controls) or answered by the server's own "permission denied" message,
on the SQL page for example.

For a read-only account, grant ``CONNECT``, ``USAGE`` on the schemas and
``SELECT`` on the tables, or membership in ``pg_read_all_data``.

.. _postgresql-differences:

Differences from MySQL in BetterMyAdmin
---------------------------------------

Schemas
    PostgreSQL has a schema level between a database and its tables. The
    tree, the breadcrumb and the addresses carry it
    (``…/db/<database>/schema/<schema>/t/<table>``), and a schema has tabs
    of its own. A connection is to one database: a query cannot join tables
    of two databases.

No configuration storage
    The :ref:`configuration storage <linked-tables>` is a set of MySQL
    tables and is not used for PostgreSQL servers. What it holds is kept in
    BetterMyAdmin's own store in :config:option:`$cfg['DataDir']` instead,
    and nothing is created in the PostgreSQL server: bookmarks, the
    server-side SQL history, saved user preferences, two-factor
    authentication, central columns, transformations and tracking (see
    :ref:`local-store`, which also says what tracking does not record), as
    well as the designer's saved pages and recent and favourite tables.

Quoting
    Identifiers are quoted with double quotes (``"Order Items"``), strings
    with single quotes. An unquoted name is folded to lower case by
    PostgreSQL, so BetterMyAdmin quotes a name whenever that is needed to
    reach the object. Backticks are not PostgreSQL syntax.

Transactions in the SQL page
    On MySQL servers every request may use another connection of the pool.
    On PostgreSQL a tab of the SQL page keeps its connection, shows whether
    a transaction is open and has Commit and Rollback buttons (see
    :ref:`postgresql-sql`). Statements that change structure (``CREATE``,
    ``ALTER``, ``DROP``) take part in a transaction on PostgreSQL and can be
    rolled back.

Estimated counts
    Row counts of large tables are estimates until you ask for the exact
    number (see :ref:`Row counts <postgresql-counts>`), and they are
    labelled as such.

The server switcher
    It changes the server and, with it, the kind of interface. Pages that
    exist for MySQL only do not appear on a PostgreSQL server and the other
    way round.

Agents
    The :ref:`agent API and MCP server <agents>` serve PostgreSQL servers:
    an agent signs in as a role, and that role's grants decide what it sees
    and changes. Tables are named with their schema, and a query can be run
    in a read-only transaction.

.. _postgresql-more:

Compare, replication, rarer objects, server export
---------------------------------------------------

:guilabel:`Compare` (a tab of a database and of a schema) compares it with
another database or schema, on the same server or on another PostgreSQL
server you are signed in to. The result is the list of objects that differ,
each with the statements that would make this side like the other one and
what each statement costs (a quick change of the catalogue, a scan of the
table, a rewrite, a loss of data). Statements that lose data are left out of
the script until you tick their object and confirm that you understand.
:guilabel:`Copy to clipboard`, :guilabel:`Download` and
:guilabel:`Open in the query page` give you the script; the page itself runs
nothing.

:guilabel:`Replication` (server level) shows the state of the server and its
standbys, slots, publications and subscriptions. Publications and
subscriptions belong to one database: choose it at the top of the page. A
publication, a subscription or a slot is created with the button above its
table and changed or dropped with the links in its row; each action shows
its statements and waits for a confirmation. The connection string of a
subscription is never shown, neither in the table nor in the statements.

The navigation tree shows the kinds of object few databases have under
:guilabel:`More objects`, one row per kind with the number of objects, and
only for kinds that have any: foreign data wrappers, foreign servers, user
mappings, casts, languages, access methods, transforms, publications and
event triggers below a database; collations, operators, operator classes and
families, text search configurations and dictionaries, extended statistics
and conversions below a schema. A row opens the list of that kind. They
follow :config:option:`$cfg['Servers'][$i]['show_inaccessible']` like the
rest of the tree.

:guilabel:`Export` at server level offers :guilabel:`Roles and tablespaces`:
a script of the roles with their attributes, memberships and settings
(including the settings a role has in one database) and of the tablespaces,
the same as ``pg_dumpall --globals-only`` writes. Reading password hashes
needs a superuser; another role gets the script without them, and the page
says so.

.. _postgresql-status:

Status and known limitations
----------------------------

Built, and tested in a browser and over the API against PostgreSQL 15 to 19:
configuration, the four authentication modes, mixed installations, and
everything this page describes. No superuser is needed.

Known limitations of what is built:

* A function, a procedure and a type have no Definition tab. A function's
  page shows its ``CREATE OR REPLACE`` statement; a type's page shows its
  parts but no ``CREATE TYPE`` statement.
* In the Execute form a ``VARIADIC`` argument is given as one array constant
  (``{2,3}``), not as a list of values.
* A result with two columns of the same name cannot be ordered by either.
* "Save as… all rows" stops at 100,000 rows.
* Operators, casts, foreign servers, publications and the other kinds listed
  under :guilabel:`More objects` have a list with Edit, Dependencies and Drop
  but no page of their own.
* :guilabel:`Compare` does not compare privileges, and between two major
  versions a view can be reported as changed because the two servers print
  its query differently. The page writes a script; it does not run it.
* :guilabel:`Roles and tablespaces` on the server's Export page does not
  write the databases themselves; export each database from its own page.
* The interface text added for PostgreSQL is English until it is translated.
* PostgreSQL 13 and 14 are not supported (see :ref:`postgresql-versions`).

Not available on PostgreSQL servers:

* bookmarks in the bottom console's drawer (the SQL page has them);
* tracking of statements run by other clients: tracking records what
  BetterMyAdmin itself runs (see :ref:`local-store`);
* the image, download and upload transformations, and the CodeMirror input
  editors;
* picking a column from the central columns in the table forms;
* importing ESRI shapefiles;
* a read-only mode for the agent API on MySQL, MariaDB and SQL Server
  servers (PostgreSQL and SQLite have one);
* "Show all" returns at most 10,000 rows, and the arrangement of a grid's
  columns is kept in the browser, not with the account.

The interface text added for PostgreSQL is English until it is translated.
