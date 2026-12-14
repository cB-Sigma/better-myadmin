.. _sqlite:

SQLite (experimental)
=====================

A BetterMyAdmin server can be a set of SQLite database files on the machine
BetterMyAdmin runs on, next to MySQL, MariaDB, PostgreSQL and SQL Server
servers in the same installation. This support is **experimental**. What
works:

* the files the configuration names, each a database, with its ``main``
  schema and what it attaches; who sees and changes which file is set per
  person (:ref:`sqlite-access`);
* the Structure page of tables (declared type and affinity, keys, indexes
  including partial and expression ones, foreign keys, triggers, ``STRICT``,
  ``WITHOUT ROWID``, generated columns) and the ``CREATE`` statements SQLite
  stored; views and virtual tables are browsed only;
* an Info tab per database: the file's path and size, page size and counts,
  journal mode, encoding, ``user_version``, ``application_id``, auto-vacuum
  and whether it can be written;
* browsing with filters, sorting and paging, editing rows in the grid, the
  insert form and deleting rows, on files the person may write;
* the SQL page with SQLite highlighting and completion (keywords, functions,
  ``PRAGMA`` names, the objects of the tab's session), a connection per tab
  with the transaction SQLite reports, and Stop at any time; a result is
  copied, or saved as CSV or JSON;
* Search: objects by a part of their name, and a table by example;
* forms that create, alter, rename, drop and empty tables, and create, change
  and drop indexes (unique, partial, on expressions), table constraints, views
  and triggers, each showing its statements before it runs
  (:ref:`below <sqlite-forms>`);
* copying a table, with or without its rows, within a file or into another
  file you may change; the normalization wizard; Find and replace and Zoom
  search on a table;
* the Designer: the tables of a database and their foreign keys as lines, a
  foreign key drawn from column to column or removed by its line, with saved
  pages and the diagram as SVG or PNG;
* Recent and Favorites above the tree, kept in the browser.

Not yet: import and export (other than saving a result), uploading and
downloading database files, editing a result of the SQL page,
maintenance from the pages (``VACUUM``, ``ANALYZE`` and ``integrity_check``
run when typed on the SQL page), ``PRAGMA`` settings, and searching the data
of a whole database. The shell is the same as on the other servers (Settings,
the console, the command palette, keyboard shortcuts), the grid links along
foreign keys and has the browse tools, and bookmarks, preferences, central
columns, transformations and tracking are kept as described below. Nothing
changes for an installation that configures no SQLite server.

The :ref:`agent API and MCP server <agents>` serve SQLite servers. An agent is
a person like any other: the :ref:`rules <sqlite-allow>` decide which files it
sees and which it may change, and a query can be run read-only.

.. _sqlite-forms:

Changing tables
---------------

The Structure page of a table has **Change**, which opens the table as a form:
its name, its columns (declared type, ``NOT NULL``, default, collation,
``CHECK``, primary key and ``AUTOINCREMENT``, unique, generated columns) and
the ``STRICT`` and ``WITHOUT ROWID`` options. Constraints of the table (primary
key, unique, check and foreign keys with their ``ON DELETE`` and ``ON UPDATE``
actions and ``DEFERRABLE``), indexes and triggers are listed below the columns
with their own forms. A database's page creates tables and views.

Every change shows the statements it will run and waits for **Go**.

SQLite's ``ALTER TABLE`` renames a table, renames a column, adds a column and
drops a column that nothing else uses. BetterMyAdmin uses it for those. For
everything else (a column's type, default or constraints, the order of the
columns, a primary key, a foreign key added or removed, ``STRICT``) it writes
the table again, the way `SQLite's documentation
<https://www.sqlite.org/lang_altertable.html#otheralter>`_ describes: a new
table is created, the rows are copied with their rowids, the old table is
dropped, the new one takes its name, and its indexes and triggers are created
again. This is one transaction. Before it is committed BetterMyAdmin checks
that no foreign key is broken (``PRAGMA foreign_key_check``) and that every
view and trigger of the database still compiles; if not, the transaction is
rolled back, the message names what would have broken and ends with *Nothing
was changed*. A large table takes as long to change this way as it takes to
copy.

A change that is a transaction of its own cannot run while the SQL page's tab
has a transaction open: commit or roll back there first.

**Empty** on a table's Operations page runs ``DELETE FROM`` after showing it;
the table, its indexes and its triggers stay. SQLite has no ``TRUNCATE``.

**Copy table** on the same page takes the name of another database of the
server in its first field. The copy is made only into a file your
:ref:`rules <sqlite-allow>` let you change; the file is attached for the copy
and detached again. A table whose rows refer to other tables is copied into
another file only if the rows there keep those references; untick *Foreign
keys* to copy it without them. Triggers are copied only when ticked, as they
are written.

None of this is offered on a file you may read and not change: its pages have
no Change, Create, Drop, Empty, Copy or Find and replace, and the server
refuses the requests.

Find and replace takes a text or, when ticked, a regular expression in
JavaScript's syntax (``$1`` for the first group); only values stored as text
are changed.

SQLite types loosely: outside ``STRICT`` tables a column takes a value of any
storage class. The grid marks a value whose class is not the one its column's
type makes (``text`` in an ``INTEGER`` column, for example), and the cell
editor and the insert form have **Store as** to choose the class written;
*automatic* lets the column's affinity decide, as ``INSERT … VALUES ('12')``
does. A database another connection holds locked is "busy": nothing was done,
and the SQL page offers **Try again**.

BetterMyAdmin opens the files with the SQLite that Node.js carries and needs
nothing else installed. A SQLite server needs Node.js 22.16 or later (the
other engines run on 22.5 or later); the 1.3.0 container image has Node.js
22.23.4, which carries SQLite 3.53.4.

.. _sqlite-config:

Configuring a SQLite server
---------------------------

A server is a SQLite server when its
:config:option:`$cfg['Servers'][$i]['engine']` is ``'sqlite'``. It has no host,
port or accounts: it is the files its configuration lists.

.. code-block:: json

    {
      "Servers": [
        { "host": "mysql.internal", "verbose": "MySQL" },
        {
          "engine": "sqlite",
          "verbose": "Application data",
          "auth_type": "signon",
          "SignonSession": "SignonSession",
          "SignonURL": "/signon",
          "sqlite_files": [{ "path": "/srv/app/app.db", "name": "app" }],
          "sqlite_directories": [
            { "path": "/srv/reports", "name": "reports", "recursive": true },
            { "path": "/srv/scratch", "name": "scratch", "read_only": false,
              "allow": { "write": ["group:analysts"] } }
          ]
        }
      ]
    }

The directives that apply are
:config:option:`$cfg['Servers'][$i]['sqlite_files']`,
:config:option:`$cfg['Servers'][$i]['sqlite_directories']`,
:config:option:`$cfg['Servers'][$i]['busy_timeout']`,
:config:option:`$cfg['Servers'][$i]['foreign_keys']`,
:config:option:`$cfg['Servers'][$i]['double_quoted_strings']`,
:config:option:`$cfg['Servers'][$i]['show_system_objects']`,
:config:option:`$cfg['Servers'][$i]['login_server']`,
:config:option:`$cfg['Servers'][$i]['single_user']`, ``verbose``,
``auth_type`` and the sign-on directives, ``user`` (the person of a
``single_user`` config login), and ``AllowDeny``. ``host``, ``port``,
``password``, ``AllowNoPassword`` and the directives that only MySQL has are
not used.

.. _sqlite-access:

Who may open a SQLite server
----------------------------

A MySQL, PostgreSQL or SQL Server server checks the name and password it is
given; a SQLite file has nobody to ask. So BetterMyAdmin itself decides, in two
steps: its login must say **who the person is**, and the rules of each file
entry say **what that person may do**. The rules are modelled on Datasette's
``allow`` blocks; like Adminer, BetterMyAdmin never opens a SQLite file for a
login nobody checked, and like CloudBeaver it offers no file a configuration
does not name.

.. _sqlite-login:

The login: who the person is
~~~~~~~~~~~~~~~~~~~~~~~~~~~~

A SQLite server is refused when the configuration is read unless its
``auth_type`` is one of these:

``auth_type: 'signon'`` (recommended)
    Your sign-on names the person: the
    :config:option:`$cfg['Servers'][$i]['SignonURL']` page, a ``SignonScript``
    or a ``SignonPage`` with its identity sources (OIDC, Cloudflare Access, a
    trusted header). With a ``SignonPage``, no database login is made: the
    person's e-mail address (else the source's subject) is the user, and the
    e-mail address and groups the source vouched for are kept for the rules.
    Another application writing the ``SignonSession`` itself may add them as
    ``BMA_signon_email`` and ``BMA_signon_groups``. The password is not read.

``auth_type: 'cookie'`` or ``'http'`` with ``login_server``
    The login form or the HTTP Basic prompt asks for a user name and password,
    and :config:option:`$cfg['Servers'][$i]['login_server']` names the server
    (one with accounts: MySQL, PostgreSQL, SQL Server) that checks them. The
    person is that user; its ``AllowDeny`` and ``AllowRoot`` rules apply too.

``auth_type: 'config'`` with ``single_user: true``
    No login: the configured ``user`` stands for the one person who uses this
    BetterMyAdmin, a local installation on their own machine.
    :config:option:`$cfg['Servers'][$i]['single_user']` says so; without it a
    config login is refused, because everyone who reached BetterMyAdmin would
    be the same person.

Anything else (``cookie`` or ``http`` without ``login_server``, the default
``cookie`` included, or ``config`` alone) stops the server at startup with an
error that names the server. ``AllowDeny`` applies to every login.

.. _sqlite-allow:

The rules: what the person may do
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

Every ``sqlite_files`` and ``sqlite_directories`` entry may carry an ``allow``
block with two lists, ``open`` and ``write``. An entry of a list is:

* ``"*"``: everyone signed in;
* ``"group:<name>"``: a member of that sign-on group or role (only sign-on
  provides groups; names are compared exactly);
* an e-mail address (it contains ``@``; compared without regard to case);
* anything else: the user name, compared exactly.

.. code-block:: json

    "sqlite_files": [
      { "path": "/srv/app/app.db", "name": "app", "read_only": false,
        "allow": { "open": ["group:support"], "write": ["group:dba", "ada@example.com"] } },
      { "path": "/srv/hr/pay.db", "name": "pay",
        "allow": { "open": ["cfo@example.com"] } }
    ],
    "sqlite_directories": [
      { "path": "/srv/reports", "name": "reports", "recursive": true }
    ]

* **No match, no file.** An entry whose ``open`` and ``write`` lists both miss
  the person is left out for them, as if it were not configured: its files are
  not listed and a name typed into the address bar is "not found", the same way
  PostgreSQL objects a role cannot use are hidden. Without ``open`` everyone
  signed in may open the entry.
* **Read-only by default.** A file is read-only unless its entry says
  ``"read_only": false``, *and* writing needs an explicit ``write`` grant even
  then; without ``write`` nobody may change it. A ``write`` grant implies
  ``open``. A file the server's operating-system user cannot write (or whose
  directory it cannot write: SQLite keeps its journal there) is read-only
  whatever the rules say.
* **Checked on the server, every time.** The rules are applied by the server
  to every request: listing, every opening of a database (also a connection
  kept from an earlier request) and every change. A person without a write
  grant gets a connection that SQLite itself opened read-only, so neither the
  pages nor SQL can change the file. A request that names no person (nobody
  signed in) opens nothing.
* **The most specific entry decides.** When a file is covered by more than
  one entry, only the narrowest one applies to it: a ``sqlite_files`` entry
  over any directory entry, and a directory entry over the one around it. A
  directory open to everyone can therefore hold a file, or a subdirectory, with
  stricter rules: people the narrower entry does not name do not see that file
  in the directory either, and its ``read_only`` and ``write`` hold whichever
  name it is opened or attached by. Two entries of the same kind for the same
  path are a configuration error; two directory entries that reach the same
  directory through a symbolic link make its files unopenable rather than
  leaving the choice to their order.

  .. code-block:: json

      "sqlite_directories": [
        { "path": "/srv/reports", "recursive": true, "read_only": false,
          "allow": { "write": "*" } },
        { "path": "/srv/reports/hr", "name": "hr",
          "allow": { "open": "group:hr" } }
      ],
      "sqlite_files": [
        { "path": "/srv/reports/salaries.db", "name": "salaries",
          "allow": { "open": "cfo@example.com" } }
      ]

  Everyone signed in reads and changes the reports, except that only
  members of ``hr`` see ``hr/…`` (read-only), and only cfo@example.com sees
  ``salaries`` (read-only), listed under that name.

.. _sqlite-files:

Which files can be opened
-------------------------

The browser never sends a path: it names a database, and the name is looked
up in the server's rules. Nothing outside them can be opened.

* A ``sqlite_files`` record is one file; its database is named by ``name``, or
  by the file's name.
* A ``sqlite_directories`` record offers every regular file directly in the
  directory whose name ends in one of its ``extensions`` (``.db``, ``.sqlite``,
  ``.sqlite3``, ``.db3`` unless given); with ``recursive``, also those of the
  directories below it. A database is named by its path below the directory,
  after ``name`` as a prefix.
* Paths are absolute. A record key that is not one of the documented ones is a
  configuration error.
* Each time a file is opened its path is resolved again: names with ``..``,
  empty segments, backslashes or NUL characters, symbolic links below a
  directory (or a configured file that is itself a link), and anything that is
  not a regular file are refused. After opening, the file is checked to be the
  one that was resolved.
* SQL cannot reach other files either: ``ATTACH`` takes only the name of a
  database of the same server (or ``':memory:'``), ``VACUUM INTO`` and the
  directory ``PRAGMA`` statements are refused, and extensions cannot be
  loaded.

Do not list a directory that users you do not trust can write to.

.. _sqlite-docker:

SQLite in the container image
-----------------------------

Mount the directory that holds the files and name it in
``BMA_SQLITE_DIRECTORY``. ``BMA_SQLITE_AUTH`` is required and says how the
person is known (:ref:`sqlite-login`): ``signon``; ``cookie`` or ``http``,
checked by the accounts of server 1 or of the server
``BMA_SQLITE_LOGIN_SERVER`` names; or ``config`` with
``BMA_SQLITE_SINGLE_USER=1``. The files are read-only unless
``BMA_SQLITE_WRITABLE=1``, which lets everyone signed in change them (for
per-person rules, configure ``sqlite_directories`` with ``allow`` blocks
instead). The SQLite server comes after the servers of
``BMA_HOST`` or ``BMA_HOSTS``; without them, the image's default ``db`` server
is not assumed.

.. code-block:: sh

    docker run -d -p 8080:80 \
        -e BMA_HOST=mysql \
        -e BMA_SQLITE_DIRECTORY=/sqlite -e BMA_SQLITE_AUTH=cookie \
        -v /srv/sqlite:/sqlite:ro \
        -v bma-data:/var/lib/bettermyadmin ghcr.io/cb-sigma/better-myadmin:latest

Mount the directory read-only (``:ro``) unless the files are to be written;
then the directory has to be writable by the container's user, for SQLite's
journal. ``BMA_SQLITE_RECURSIVE=1`` offers the directories below it too and
``BMA_SQLITE_LABEL`` names the server in the server list. A
configuration file (:ref:`docker-custom`) can list several files and
directories with their own rules instead.

.. _sqlite-limits:

Known limits
------------

* One process per open connection: a statement can be cancelled at any time
  (the process is ended; SQLite's journal keeps the file whole), at the cost of
  a process start per new connection. At most 64 exist at a time.
* There are no row estimates (SQLite keeps none without ``ANALYZE``) and no
  comments on objects.
* Text that contains a NUL character is shown up to the NUL.
* ``REAL`` values are shown with every digit the double holds
  (``22.049999999999997``).
* The SQL page asks for no confirmation before ``DROP``, or before ``DELETE``
  and ``UPDATE`` without ``WHERE``.
* Windows paths are untested.

Bookmarks, preferences and tracking
-----------------------------------

SQLite has no configuration storage and BetterMyAdmin writes none into your
files. Bookmarks, saved preferences, the kept query history, two-factor
authentication, central columns, transformations and tracking are kept in
BetterMyAdmin's own store, per person as the sign-on names them: see
:ref:`local-store`. Tracking records the changes of rows made in the grid
and the insert form; statements typed on the SQL page are not recorded.
