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
* Search: objects of a database or schema by a part of their name, and a
  table by example, the result opening in Browse with that filter.
* The Designer of a database or schema: its tables and the foreign keys
  between them as lines, read only; pages are saved, and the diagram is
  exported as SVG or PNG.
* Recent and Favorites above the tree, kept in the browser.
* The same shell as the other servers: Settings, the bottom console, the
  command palette and keyboard shortcuts. In the grid a foreign-key value
  links to the row it refers to, the insert, edit and search forms offer the
  values a key can take, and columns can be hidden and moved, every row shown,
  and selected rows copied or exported as CSV or JSON.

Not yet: export and import, editing a result of the SQL page, accounts and
permissions (logins, users, roles; sign-on does not create logins), the
administration pages (activity, settings, jobs), the forms that create and
alter objects (and with them changing relations in the Designer), executing a
procedure from a form, query plans, searching the data of a whole database,
sequences, the spatial types (``geometry`` and ``geography`` are shown as
values, with no editor or map). BetterMyAdmin does not yet warn when a table
without a key is paged without an order.

The :ref:`agent API and MCP server <agents>` serve SQL Server: an agent signs
in as a login, and that login's permissions decide. Query plans and read-only
queries are not offered there.

Bookmarks, preferences and tracking
-----------------------------------

SQL Server has no configuration storage, and BetterMyAdmin creates nothing
in your databases. Bookmarks, saved preferences, the kept query history,
two-factor authentication, central columns, transformations and tracking
are kept in BetterMyAdmin's own store, per login: see :ref:`local-store`.
Tracking records the changes of rows made in the grid and the insert form;
statements typed on the SQL page are not recorded.
