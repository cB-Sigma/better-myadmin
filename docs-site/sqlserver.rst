.. _sqlserver:

SQL Server (experimental)
=========================

A BetterMyAdmin server can be a Microsoft SQL Server, next to MySQL, MariaDB,
PostgreSQL and SQLite servers in the same installation. This support is
**experimental**: you can browse a SQL Server, edit its rows, run T-SQL, search
it and draw its tables, while export and import, accounts, the administration
pages and the forms that create and alter objects are not built yet (see
:ref:`sqlserver-pages`). Nothing changes for an installation that configures
no SQL Server.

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
engines; the sign-on helper's ``SignonPage`` creates logins on MySQL, MariaDB
and PostgreSQL only, so a sign-on to a SQL Server passes the user and
password of an existing login.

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
  offers to reload it or to save anyway.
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

Not yet: editing a result of the SQL page, accounts and
permissions (logins, users, roles; sign-on does not create logins), the
administration pages (activity, settings, jobs), query plans, searching the
data of a whole database, emptying a table from a form (``TRUNCATE TABLE`` on
the SQL page does it), copying a whole database, and a map or a shape editor
for the spatial types (``geometry`` and ``geography`` are read and edited as
their text, ``POINT (1 2)``).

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
compressed (gzip, zip) as for the other servers. Not written: logins, users,
roles and permissions, extended properties, CLR assemblies and their types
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

The :ref:`agent API and MCP server <agents>` serve SQL Server: an agent signs
in as a login, and that login's permissions decide. Query plans and read-only
queries are not offered there.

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
