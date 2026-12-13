.. _sqlite:

SQLite (experimental)
=====================

A BetterMyAdmin server can be a set of SQLite database files on the machine
BetterMyAdmin runs on, next to MySQL, MariaDB, PostgreSQL and SQL Server
servers in the same installation. This support is **experimental**: the files
can be listed, browsed, and their tables, indexes, triggers and views read with
the ``CREATE`` statements SQLite stored; the SQL console and editing rows come
with the next steps, and import, export and the forms that create and alter
objects later. Nothing changes for an installation that configures no SQLite
server.

SQLite 3.54 is the one Node.js 22.16 or later carries; BetterMyAdmin opens the
files with it and needs nothing else installed.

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
            { "path": "/srv/scratch", "name": "scratch", "read_only": false }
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
:config:option:`$cfg['Servers'][$i]['show_system_objects']`, ``verbose``,
``auth_type`` and the sign-on directives, and ``AllowDeny``. ``host``,
``port``, ``user``, ``password``, ``AllowNoPassword``, ``AllowRoot`` and the
directives that only MySQL has are not used.

.. _sqlite-access:

Who may open a SQLite server
----------------------------

A MySQL, PostgreSQL or SQL Server server checks the name and password it is
given; a SQLite file has nobody to ask. So who may open a SQLite server is
BetterMyAdmin's decision alone, and the configuration has to state it:

``auth_type: 'signon'`` (recommended)
    Your sign-on decides, as for any other signon server: the
    :config:option:`$cfg['Servers'][$i]['SignonURL']` page, a
    ``SignonScript`` or a ``SignonPage`` with its identity sources (OIDC,
    Cloudflare Access, a trusted header). The name it gives is the user shown
    in BetterMyAdmin and is what ``AllowDeny`` rules match; the password it
    gives is not read.

``auth_type: 'config'``
    Whoever can reach BetterMyAdmin opens the server without a form, as with
    phpMyAdmin's config authentication. Use it only behind a gate of your own
    (a reverse proxy that authenticates, a private network) or limit it by
    address with :config:option:`$cfg['Servers'][$i]['AllowDeny']`.

``'cookie'`` (the default) and ``'http'`` are refused for a SQLite server when
the configuration is read: a login form or an HTTP Basic prompt would take any
name and password, and an open server by default is not a default anyone should
get without saying so. For the same reason the login form of another server
never logs in to a SQLite server, whatever it posts.

**Read-only unless granted.** Every file and directory rule is read-only
unless it says ``"read_only": false``. A configuration that lists a directory
by mistake exposes it for reading, not for writing; writing is a decision made
per rule. A file the server's user cannot write (or whose directory it cannot
write: SQLite keeps its journal there) is read-only whatever its rule says.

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
``BMA_SQLITE_DIRECTORY``. ``BMA_SQLITE_AUTH`` is required and says who may
open it (``config`` or ``signon``, as above); the files are read-only unless
``BMA_SQLITE_WRITABLE=1``. The SQLite server comes after the servers of
``BMA_HOST`` or ``BMA_HOSTS``; without them, the image's default ``db`` server
is not assumed.

.. code-block:: sh

    docker run -d -p 8080:80 \
        -e BMA_HOST=mysql \
        -e BMA_SQLITE_DIRECTORY=/sqlite -e BMA_SQLITE_AUTH=config \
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
* Windows paths are untested.
